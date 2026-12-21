const { app } = require("@azure/functions");
const { loadManifest, findDomain, pickArtifact, findArtifactByPublicPath } = require("../lib/manifest");
const { preferredRdfType } = require("../lib/negotiate");
const { getAppShell } = require("../lib/shell");

// Maps a negotiated RDF media type to the artifact "kind" we prefer to
// redirect to. Vocabulary is the default; a context negotiation could be
// added as its own Accept profile if/when the manifest publishes one.
const MEDIA_TYPE_TO_KIND = {
  "application/ld+json": "vocabulary",
  "text/turtle": "vocabulary",
  "application/rdf+xml": "vocabulary",
};

/**
 * Every response this Function returns depends on the manifest's current
 * content — which artifact kinds/statuses exist for a domain, and which
 * URLs they're published under. That can change at any time a new
 * manifest is published (a file added, a version promoted/deprecated,
 * etc.), independently of this Function's own code or deploy. Without an
 * explicit Cache-Control header, a browser or intermediate CDN is free to
 * cache any of these responses under its own heuristics — including a
 * "not found, here's the app shell instead" response from *before* the
 * manifest gained an entry a request now matches, which then keeps being
 * served indefinitely even after the manifest is correctly updated. This
 * bit us for real: /voc/rail/rail-context.jsonld kept returning the app
 * shell in a browser well after the manifest was updated to include a
 * matching `context` artifact for it, purely from a stale cached
 * response — server-side re-testing against the live manifest at the
 * time showed the correct 303 immediately. Applied to every branch below
 * (200, 303, 404, 502) so this class of bug can't recur for any path.
 */
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * CORS headers added to every resolver response, including the 303
 * redirects. Browsers check Access-Control-Allow-Origin on the redirect
 * response itself before following it, so the GitHub Pages target already
 * sending "*" is not enough: without this, cross-origin fetch() calls from
 * other sites (e.g. https://gs1-epcis-reg.org, https://gs1-epcis-ds.org)
 * to https://ref.gs1.ch/voc/... fail with a CORS error. The vocabularies
 * are public, unauthenticated Linked Data, so any origin may read them.
 */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type",
  "Access-Control-Expose-Headers": "Location",
  "Access-Control-Max-Age": "86400",
};

/**
 * Single entry point for every public path under the resolver host, all
 * of which now live under the /voc prefix (https://ref.gs1.ch/voc/...).
 * Two distinct request shapes are handled here, both driven entirely by
 * the manifest — nothing is hard-coded:
 *
 *  1. A direct artifact identifier, e.g.
 *     /voc/rail/voc/data/gs1RailVoc.jsonld — this is one of the
 *     manifest's own `artifact.url` values (already published with a
 *     /voc/ prefix by generate-manifest.mjs's PUBLIC_BASE_URL, unchanged
 *     by the move below). Always 303-redirects to that artifact's
 *     `source` (the physical GitHub Pages bytes), regardless of Accept —
 *     an explicit file reference isn't negotiable, it names one
 *     representation directly.
 *
 *  2. A term/domain resolver path, e.g. /voc/rail or /voc/rail/geo —
 *     negotiated by Accept header:
 *       - RDF media types -> 303 to the domain's vocabulary artifact's
 *         `source`, with a #localName fragment for term requests.
 *       - text/html (browsers, default) -> 200 with the SPA app shell.
 *     A path with more than one extra segment under the domain (e.g.
 *     /voc/rail/voc/data — a "hash URI" vocabulary's own namespace base,
 *     whose real per-term addresses are .../data#term) is treated the
 *     same way minus the fragment guess, since fragments never reach the
 *     server at all — see the comment further down for how the term
 *     actually gets resolved in that case.
 *
 * staticwebapp.config.json rewrites every otherwise-unmatched path under
 * /voc/* to /api/resolve while preserving the original request path in
 * the "x-ms-original-url" header (Azure Static Web Apps sets this
 * automatically on rewritten requests) — that's how this single Function
 * route can serve an unbounded number of resolver/artifact paths. Case 1
 * matches on the full path (artifact.url already includes /voc/), so only
 * Case 2's parsing needs to strip the leading /voc segment below before
 * reading the domain/term out of what's left.
 */
async function resolve(request, context) {
  const originalUrl = request.headers.get("x-ms-original-url") || request.url;
  const path = safePathname(originalUrl);

  const acceptHeader = request.headers.get("accept");
  const rdfType = preferredRdfType(acceptHeader);

  let manifest;
  try {
    manifest = await loadManifest();
  } catch (err) {
    context.error("manifest load failed", err);
    return rdfType
      ? { status: 502, headers: NO_STORE, jsonBody: { error: "registry manifest unavailable" } }
      : htmlShellResponse(502);
  }

  // Case 1: does this path match a known artifact's own public URL?
  const directArtifact = findArtifactByPublicPath(manifest, path);
  if (directArtifact) {
    return { status: 303, headers: { Location: directArtifact.source, Vary: "Accept", ...NO_STORE } };
  }

  // Case 2: resolver shapes under a known domain.
  //   /{domainSlug}                    -> domain overview
  //   /{domainSlug}/{term}             -> a single term (the "slash URI" style)
  //   /{domainSlug}/anything/deeper    -> typically a "hash URI" vocabulary's
  //     own namespace base (e.g. /rail/voc/data, whose real terms are
  //     addressed as /rail/voc/data#term — a fragment, which browsers never
  //     send to the server at all). We can't know which term was meant
  //     server-side in that case, so: HTML clients still get the app shell
  //     (client-side JS then reads the fragment and redirects — see
  //     HashFragmentRedirect in src/App.tsx); RDF clients get redirected to
  //     the domain's whole vocabulary document instead of a guessed,
  //     likely-wrong #fragment, and resolve the term themselves client-side.
  const allSegments = path.split("/").filter(Boolean);
  // Every resolver/artifact path lives under /voc — drop that one leading
  // segment so domainSlug/termName below are read from what follows it,
  // e.g. /voc/rail/geo -> ["rail", "geo"]. A bare /voc (or /voc/) has no
  // segments left after this and correctly falls through to "no domain".
  const segments = allSegments[0] === "voc" ? allSegments.slice(1) : allSegments;
  const [domainSlug, termName] = segments;
  const domain = domainSlug ? findDomain(manifest, domainSlug) : undefined;

  if (!domain) {
    return rdfType
      ? { status: 404, headers: NO_STORE, jsonBody: { error: `unknown path '${path}'` } }
      : htmlShellResponse(404);
  }

  if (rdfType) {
    const kind = MEDIA_TYPE_TO_KIND[rdfType] || "vocabulary";
    const artifact = pickArtifact(domain, kind);
    if (!artifact) {
      return {
        status: 404,
        headers: NO_STORE,
        jsonBody: { error: `no ${kind} artifact published for domain '${domainSlug}'` },
      };
    }
    // NOTE: per-term fragment addressing assumes the vocabulary publishes
    // term nodes at "<artifact.source>#<localName>". If your repository
    // instead publishes one file per term, replace this with a
    // manifest-driven per-term URL lookup instead of a fragment.
    const hasExactlyOneExtraSegment = segments.length === 2;
    const location = hasExactlyOneExtraSegment ? `${artifact.source}#${encodeURIComponent(termName)}` : artifact.source;
    return {
      status: 303,
      headers: { Location: location, Vary: "Accept", ...NO_STORE },
    };
  }

  return htmlShellResponse(200);
}

function htmlShellResponse(status) {
  try {
    const html = getAppShell();
    return {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8", Vary: "Accept", ...NO_STORE },
      body: html,
    };
  } catch (err) {
    // Only reachable if the "Copy SPA shell into API" workflow step didn't
    // run (e.g. a local `func start` without first building the frontend).
    // A plain error instead of a redirect, deliberately: redirecting back
    // to a /voc/* path that also renders through this same function could
    // loop.
    return {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE },
      body: `app shell unavailable: ${err.message}`,
    };
  }
}

function safePathname(url) {
  try {
    return new URL(url, "https://placeholder.invalid").pathname;
  } catch {
    return "/";
  }
}

async function resolveWithCors(request, context) {
  if (request.method === "OPTIONS") {
    return { status: 204, headers: CORS_HEADERS };
  }
  const response = await resolve(request, context);
  return { ...response, headers: { ...CORS_HEADERS, ...(response.headers || {}) } };
}

app.http("resolve", {
  route: "resolve",
  methods: ["GET", "OPTIONS"],
  authLevel: "anonymous",
  handler: resolveWithCors,
});
