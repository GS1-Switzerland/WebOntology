# GS1 Web Ontology & Vocabulary Explorer

A state-of-the-art single-page application that renders GS1 sector/domain
ontologies and vocabularies — published as versioned JSON-LD on GitHub
Pages — as a browsable, searchable, filterable, human-readable website,
and resolves individual term URLs (e.g. `https://ref.gs1.ch/voc/rail/my_term`)
with real HTTP content negotiation.

Stack: React 18 + TypeScript + Vite + Tailwind, React Router, TanStack
Query, i18next, Fuse.js, deployed to **Azure Static Web Apps** with a
companion Azure Function for content negotiation.

---

## 1. Why this isn't "just a React app"

A pure client-side SPA can render JSON-LD beautifully, but it **cannot**
by itself do two things the brief asks for:

1. **HTTP content negotiation** (serve HTML to browsers, JSON-LD/Turtle to
   Linked Data clients from the *same* URL) — negotiation has to happen
   before any HTML is sent, which means at the edge/server, not in
   client-side JavaScript.
2. **Directory discovery** — GitHub Pages is static file hosting with no
   directory-listing API, so the SPA has no way to ask "what domains and
   artifact files exist?" unless something publishes an index.

Both are solved the same way most production Linked Data sites solve
them: a small, stateless resolver in front of the static content. It
handles two distinct request shapes, both driven entirely by the
manifest:

1. **A direct artifact identifier** — a request path that matches one of
   the manifest's own `artifact.url` values, e.g.
   `https://ref.gs1.ch/voc/rail/gs1RailVoc.jsonld`. Always
   303-redirects to that artifact's `source` (see §2a below), regardless
   of `Accept` — an explicit file reference names one representation
   directly, there's nothing to negotiate.
2. **A term/domain resolver path** — `/rail` or `/rail/geo` — negotiated
   by `Accept`: RDF media types get a 303 to the domain's vocabulary
   `source` (with a `#localName` fragment for term requests), `text/html`
   gets the SPA app shell.

```
                    ┌─────────────────────────────┐
 Browser  ────────▶ │ Azure Static Web App         │
 (Accept: text/html)│  staticwebapp.config.json    │
                     │  routes "/*" → /api/resolve │
                     └───────────────┬─────────────┘
                                     │
                                     ▼
                        ┌───────────────────────┐
                        │ Azure Function: resolve│
                        │  - reads Accept header │
                        │  - loads manifest.jsonld│──▶ GitHub Pages
                        │  - HTML → app shell    │    (JSON-LD source of truth)
                        │  - RDF  → 303 redirect │
                        └───────────┬────────────┘
                                    │ (HTML case)
                                    ▼
                        React Router takes over client-side,
                        fetches the domain's JSON-LD directly
                        from GitHub Pages, and renders it.
```

See `api/src/functions/resolve.js` for the implementation and
`staticwebapp.config.json` for the routing rules that wire it in.

---

## 2. The manifest: the one piece of required repo-side work

**Automating this:** [`scripts/generate-manifest.mjs`](./scripts/generate-manifest.mjs)
scans a published gh-pages checkout — `current/sectors/<sector>/<domain>/...`
(+ `current/shared/<domain>/...` for cross-sector domains) plus every
historical `versions/<tag>/...` snapshot — and writes
`registry/manifest.jsonld`. Built specifically against
`GS1-Switzerland/WebOntology`'s real `promote-to-prod.yml` and verified
against its actual, already-published manifest. Every past `versions/<tag>/`
becomes a `status: "deprecated"` entry with its own permanent, versioned
URL — this is what makes older versions browsable, per the original brief.
See [`scripts/PROMOTE_TO_PROD.md`](./scripts/PROMOTE_TO_PROD.md) for the
exact diff against the real workflow file. The same run also writes
`registry/sitemap.xml` next to the manifest: the explorer's domain pages
plus every `current` and `deprecated` artifact URL (`staging` is left
out), each with a `lastmod`. Those URLs are on `ref.gs1.ch`, so
[`public/robots.txt`](./public/robots.txt), served at
`https://ref.gs1.ch/robots.txt`, names the sitemap; that's what lets
search engines accept a sitemap hosted on GitHub Pages for them.
Everything below still applies
if you'd rather hand-maintain the file, or as background for what the
generator produces.

GitHub Pages cannot be directory-listed, so this app (and any other
consumer) needs a published **catalog** to discover what exists. Publish
one JSON-LD/JSON file at:

```
https://gs1-switzerland.github.io/WebOntology/registry/manifest.jsonld
```

Its contract is documented in [`manifest.schema.json`](./manifest.schema.json)
and a fully worked example is in [`public/sample-manifest.json`](./public/sample-manifest.json)
(covers the `rail` and `ind/bearing` domains from the brief, including a
`staging` version). In short: for every domain, list its sector code and
every published artifact (context / ontology / vocabulary / SHACL /
schema) with its URL, media type, version and lifecycle `status`
(`current` / `staging` / `deprecated`).

Regenerating this file should be part of your existing release CI in the
`WebOntology` / definitions repo — a simple script that walks the
repo's known publish locations and versions is enough; it doesn't need to
be clever, because the SPA never guesses at file locations, it only reads
this index.

**Each artifact carries two URLs, not one** — this trips people up, so to
be explicit:

| Field | Example | Meaning |
|---|---|---|
| `url` | `https://ref.gs1.ch/voc/rail/gs1RailVoc.jsonld` | The stable **public identifier** — what other JSON-LD files' `@context`/`@id` point at, what the UI links to, what content negotiation redirects to. A "Cool URI"; it should never need to change. |
| `source` | `https://gs1-switzerland.github.io/WebOntology/current/sectors/tran/rail/vocabularies/gs1RailVoc.jsonld` | Where the bytes **actually live today**. The SPA's own `fetch()` calls and the resolver Function's redirects use this. Free to change (repo reorg, hosting migration) without breaking any external reference to `url`. |

The resolver Function indexes every `artifact.url` from the manifest and
303-redirects matching requests to the corresponding `source` — so
`url` paths never need to correspond to any real file layout on any
host; they're resolved purely through this manifest-driven lookup.

**Everything else in the app is driven entirely by this manifest and the
JSON-LD files it points to.** No sector, domain, term, or file name is
hard-coded anywhere except a bundled fallback snapshot, described next.

### 2b. Sector codelist — also fetched at runtime, not hard-coded

The GS1 Sector list (Section A–U) is published as its own resource,
separately from the domain manifest, since it changes far less often and
may be reused by other GS1 tooling:

```
https://gs1-switzerland.github.io/WebOntology/registry/sectors.jsonld
```

Contract: [`sectors.schema.json`](./sectors.schema.json). Worked example:
[`public/sample-sectors.json`](./public/sample-sectors.json) (the exact
21-sector list from the brief). The SPA fetches this at startup
(`loadSectors()` in `src/lib/registryClient.ts`, via `useSectors()`) and
treats it as the source of truth — **adding, renaming, or reordering a
sector needs no SPA code change or redeploy**, only an update to this file
in the definitions repo.

`src/config/sectors.ts` still exists, but only as a **bundled fallback
snapshot**: if the fetch fails (network hiccup, momentary GitHub Pages
outage, misconfigured `VITE_SECTORS_PATH`), the app quietly falls back to
it so sector navigation never breaks. It's a safety net, not the source
of truth — keep it roughly in sync, but it doesn't need to be perfectly
current.

### 2c. Domain codelist — same pattern, for domain display names

Analogous resource for domain display names (`registry/domains.jsonld`),
since the manifest's own `DomainEntry.label` is auto-generated by
`generate-manifest.mjs` (title-cased slug, or a sidecar override) and a
hand-curated name is often nicer:

```
https://gs1-switzerland.github.io/WebOntology/registry/domains.jsonld
```

Contract: [`domains.schema.json`](./domains.schema.json). Worked example:
[`public/sample-domains.json`](./public/sample-domains.json). Fetched via
`loadDomains()` / `useDomains()`, same resilience pattern (falls back to
`src/config/domains.ts` on failure). Wherever a domain name is shown
(home page, sector page, domain page, term page breadcrumbs), the
preference order is: `domains.jsonld`'s `codeName` first, then the
manifest's own `DomainEntry.label` — except the domain page's own H1
heading, which prefers the vocabulary's own `dc:title` (richer/more
specific, e.g. "GS1 Rail Vocabulary") ahead of both.

**Accepts two JSON shapes**, resolved by `extractCodeListArray()` in
`src/lib/registryClient.ts` (shared with `loadSectors()`): a bare
top-level array, or an object with the array under a `"domains"` key —
**or, for compatibility with an already-published hand-authored file, a
`"sectors"` key** (it was copied from a `sectors.jsonld` template and
kept that key name even though its entries are `Gs1Domain`, not
`Gs1Sector`). New files should prefer `"domains"` as the key name, but
either works with no code change.

---

## 2d. Browsing deprecated versions

The domain page (`src/pages/DomainPage.tsx`) always shows a Current /
Staging toggle (never hidden, even if one side has nothing published
yet — see `domain.artifactsEmpty` / `domain.termsEmpty`), plus a
Deprecated tab once a domain has `status: "deprecated"` artifacts (one
set per historical `versions/<tag>/` snapshot the generator produced),
with a version dropdown built from the distinct `versions/<tag>` segments
found in those artifacts' URLs (`deprecatedVersionTags()` / `versionTagOf()`
in `src/lib/registryClient.ts`). Selecting a version loads and parses only
that snapshot's own vocabulary files — historical versions are never
merged together into one term list.

## 2e. Comparing two versions of a term

The term detail page (`src/pages/TermPage.tsx`) has its own version
switcher (top right, next to the term title — shows which of
Current/Staging/a specific deprecated version is being viewed, reflected
in the URL as `?status=staging` or `?status=deprecated&v=v1.0.0` so a
specific version is linkable/shareable) plus a "Compare versions" toggle
that reveals `src/components/VersionCompare.tsx`: pick any two versions
(e.g. Current vs. Staging, or Current vs. a specific deprecated
`v0.1.2`) and get a field-by-field diff table (label, description, type,
`sw:term_status`, every relation predicate — union of both sides, changed
rows highlighted) plus a collapsible raw JSON-LD line diff (via `diff`/jsdiff).
Both sides load independently through `useTermAtVersion()`, so a term
that doesn't exist yet in one of the two versions is reported clearly
rather than erroring.

## 2f. What changed across a whole domain

The domain page's Terms section has its own "Compare versions" toggle,
revealing `src/components/DomainVersionDiff.tsx` — same two version
pickers, but diffs the *entire* term list at once (`diffTermSets()` in
`src/lib/termDiff.ts`, matched by `localName`) into three columns:
**Added** (only in the newer side), **Removed** (only in the older side),
**Changed** (present in both, at least one field differs — reusing the
same `buildFieldRows()` the single-term compare uses, so "changed" here
means exactly what it means there). Unchanged terms are counted but not
listed, to keep the panel focused. Clicking any "Changed" term links
straight into that term's own compare view
(`/{domain}/{term}?compareA=current&compareB=deprecated:v0.1.2`) with
both sides already selected — `TermPage.tsx` reads `compareA`/`compareB`
from the URL, seeds the compare panel from them, and opens it
automatically.

## 2g. Hash-URI terms (…/voc/data#term) also resolve

Some published vocabularies address individual terms as URL *fragments*
of one shared document (`rail:railRunDistance` =
`https://ref.gs1.ch/voc/rail/gs1RailVoc.jsonld#railRunDistance`) rather than as
separate paths (`/rail/railRunDistance`). Fragments are never sent to a
server by any browser, so this can only be resolved client-side:
`HashFragmentRedirect` in `src/App.tsx` reads `window.location.hash` once
the app shell has loaded and silently redirects
`/rail/voc/data#railRunDistance` to the SPA's own `/rail/railRunDistance`
route. Server-side, `api/src/functions/resolve.js` was previously
misreading the extra path segment (`/voc/data`) as a term name for
`/rail/voc/data` — it now recognises that shape and, for RDF-negotiating
clients, redirects to the whole vocabulary document instead of a
guessed-and-likely-wrong fragment (the client resolves the actual
fragment itself); for browsers it serves the app shell exactly as before,
letting the client-side redirect above take over.

## 2h. Linking known external types to their real definition

On the term detail page, `rdf:type` values are linked to their external
definition where one is reliably known —
`src/lib/vocabLinks.ts::resolveTypeDefinitionUrl()` — covering
`schema:`/schema.org (links to the type's own IRI, already the canonical
page), `gs1:`/GS1 Web Vocabulary (links to `https://ref.gs1.org/voc/{name}`,
which is **not** the same host as the raw namespace IRI), the core W3C
vocabularies (`rdf:`, `rdfs:`, `owl:`, `xsd:`), and falls back to linking
any other already-expanded absolute IRI to itself. Recognises both
compact (`gs1:MeasurementType`) and expanded forms, since types are often
left compact when their prefix is only defined in a remote `@context`
this app deliberately doesn't fetch (see `vocabParser.ts`). Returns
`undefined` — rendered as plain, unlinked text — for anything it can't
confidently resolve, rather than guessing.

## 2h-2. Unit of measure

`schema:unitCode` (the property GS1 vocabularies use to record a term's
unit — e.g. rail's `en15654Speed` carries `"schema:unitCode": "KMH"`) is
now extracted (`vocabParser.ts` → `VocabTerm.unitCode`) and shown both on
the term detail page and as a small badge in term list rows —
previously it was silently dropped (present only in the raw JSON-LD
panel). `src/lib/unitCodes.ts::describeUnitCode()` expands common
UN/CEFACT Recommendation 20 codes to a human-readable label ("KMH" →
"KMH (kilometre per hour)"); an unrecognised code is still shown as-is.
Also included in the version-compare field diff (`termDiff.ts`), so a
unit change between versions shows up there too.

## 2h-3. Term links always point at the version you're currently viewing

Term rows on the domain page, and a term's own Permalink field, now
carry the same `?status=`/`?v=` query parameters as whatever you're
currently browsing (`buildVersionQuery()` in `registryClient.ts`, the
same scheme `TermPage.tsx` itself reads). Previously these always linked
to bare `/{domain}/{term}` — clicking a term while looking at Staging or
a specific Deprecated version silently dropped you back to Current. The
Permalink shown on a term page is likewise now specific to the version
being viewed, not always "current".

## 2h-4. Semantic graph viewer

Every domain overview has a **Semantic graph** button. It opens the
domain's ontology/vocabulary as an interactive semantic-web graph at
`/voc/{domain}?view=graph` (keeping `?status=`, `&v=` and `&lng=`), so
links to a specific version's graph are shareable. A query parameter
rather than a path of its own, because `/voc/{domain}/{anything}` is
already the term route — no change to `api/resolve` or
`staticwebapp.config.json` was needed.

- **Model** — `src/lib/ontologyGraph.ts` turns the parsed `VocabTerm[]`
  into nodes and edges (pure, unit-tested in
  `src/lib/__tests__/ontologyGraph.test.ts`). Notation loosely follows
  VOWL: classes are circles, properties small boxes connected by
  *domain* (dashed) and *range* (arrow) edges, datatypes yellow
  rectangles (one per property, so `xsd:string` never becomes a hub),
  external terms (`gs1:`, `schema:`, `owl:Thing`, …) dashed, subclass
  arrows hollow triangles, deprecated terms greyed out.
- **Rendering** — `src/pages/OntologyGraphPage.tsx`, using Cytoscape.js
  with the fCoSE force-directed layout. Lazy-loaded like the validator,
  so it adds nothing to normal page loads.
- **Labels** — every node shows its label and, below it, its ID
  (`Nominal Value` / `rail:nominalValue`); property arrows likewise.
- **Multiple domains/ranges** — `rdfs:domain`/`rdfs:range`,
  `schema:domainIncludes`/`schema:rangeIncludes` and `owl:unionOf` domains
  are all drawn: `rail:nominalValue` gets an edge from both
  `schema:Observation` and `rail:NominalValueSet` (two arrows in *Properties
  as arrows* mode). The parser now also records these, so they appear on
  the term detail page too.
- **Deprecated terms** (`sw:term_status "deprecated"`, and `owl:deprecated` /
  `schema:supersededBy` in external vocabularies) are drawn greyed out,
  their relations too, and flagged *Deprecated* in the tooltip. The
  *Deprecated terms* toggle hides them.
- **Click** on any element of the domain (node, or property arrow) opens
  the existing term detail view at the same version/language. External
  terms pointing into another registry domain (`https://ref.gs1.ch/voc/disco/…`)
  open that domain's term page.
- **External vocabularies** — type a term into *Load external term*
  (`schema:CheckAction`, `epcis:SensorReport`, a full IRI works too), or
  click an external node and choose *Load relations* (double-click does it
  directly). The viewer downloads that vocabulary once and adds everything
  that belongs to the term: for a class its whole superclass chain, direct
  subclasses and every property with it as (soft) domain plus their
  ranges; for a property its domains, ranges and super/subproperties.
  Loaded terms are drawn in indigo and can be expanded further; the
  loaded terms are listed as chips (× removes them) and kept in the URL
  (`&ext=schema:CheckAction,epcis:SensorReport`), so the view can be
  shared. Sources — schema.org, GS1 Web Vocabulary, EPCIS, CBV — are
  configured in `src/config/externalVocabularies.ts` (Turtle files from
  the vocabularies' official GitHub repositories, which allow CORS); see
  the comment there before pointing one at another host, since that host
  must then be added to the CSP. Loader: `src/lib/externalVocab.ts`,
  tested in `src/lib/__tests__/externalVocab.test.ts`.
- **Controls** — search/highlight, layouts (force-directed, hierarchy,
  concentric, circle), *Properties as arrows* (VOWL-style labelled
  domain→range edges), *Code values* (SKOS concepts / individuals, off by
  default — can be hundreds), *Deprecated terms*, *External terms*,
  *See-also links* (`rdfs:seeAlso`, `sai:usedWithLinkType`), zoom/fit, PNG
  export, full screen, hover-highlighting of neighbours with a tooltip.
  Graph updates (loading a term, toggling) keep the existing node
  positions; ↻ re-runs the layout from scratch.

---

## 2i. SHACL Validator

`/validate` — upload a file, drag-and-drop it, or paste a URL (fetched
with `Accept: application/ld+json, text/turtle` — a content-negotiating
resolver URL like `https://ref.gs1.ch/voc/rail/geo` returns the
machine-readable form automatically, the same way `curl -H "Accept:
application/ld+json"` does). The validator then:

1. **Detects every domain the data plausibly belongs to** — not just one
   best guess, since a single document (e.g. an EPCIS event) can
   legitimately mix terms from several domains at once (GS1 Discovery
   Service "disco" master-data terms alongside "rail" sensor terms, say).
   `detectDomainsForData()` in `src/lib/shaclAdapter.ts` combines two
   signals: **(1) the document's own `@context`** — every string URL in
   it is checked against every artifact `url` in the manifest first, since
   a document explicitly declaring which vocabulary it uses is the
   strongest signal there is; **(2) term-IRI overlap** as a fallback/
   supplement — every published domain's term IRIs are loaded and ranked
   by how many of the data's used predicate/type IRIs they define. Every
   domain either signal finds is included (shown with a small "detected
   via @context" / "detected via term overlap" tag); each can be removed,
   and further domains added manually via a dropdown — validation always
   runs against the **union** of all currently-selected domains' shapes.
2. **Resolves shapes to validate against** — every published SHACL file
   for that domain+version if any exist (shown as a checklist so specific
   files can be included/excluded — "gezielt nur mit denen validieren");
   otherwise a shapes graph **heuristically inferred from the domain's
   own ontology** (`inferShapesFromOntology()` — one `sh:NodeShape` per
   OWL/RDFS class, `sh:property` per property whose `rdfs:domain` matches,
   `sh:datatype`/`sh:class` from `rdfs:range` where stated). Inferred
   shapes are **always** presented with an explicit "⚠️ estimated rules"
   banner — never silently treated as authoritative, since plain RDFS/OWL
   gives no reliable basis for cardinality (`sh:minCount`/`sh:maxCount`
   are deliberately never guessed).
3. **Runs SHACL validation** (`rdf-validate-shacl`) and shows a compact
   report — conforms yes/no, violation/warning/note counts — with each
   result expandable for full detail (focus node, path, source shape,
   constraint, offending value).
   Before validating, the data graph is enriched with the RDFS facts SHACL
   targeting needs but EPCIS instance data never states — the EPCIS event
   class hierarchy and `rdfs:range`-derived types for nested nodes
   (`sensorMetadata`, `sensorReport`, `readPoint`, …) from the official
   EPCIS 2.0 ontology, plus the domain vocabularies' own subclasses,
   ranges and code-list individuals (`src/validator-core/entailment.ts`).
   The report states **how much was actually checked** (focus nodes,
   matched vs. total shapes, list of shapes that matched nothing). If no
   shape matched any node, it shows **"⚠ Nothing was checked"** instead of
   "✓ Data conforms" — SHACL's `conforms` is vacuously true in that case.
   SHACL-SPARQL constraints (`sh:sparql`) are evaluated too, with a
   WebAssembly SPARQL engine (Oxigraph) that is only downloaded when a
   shapes file actually contains one. A SPARQL constraint that can't run
   (e.g. undeclared prefixes) is listed above the report, never silently
   passed.

**Also offered in context**: the domain page has a "Validate data against
this domain" link scoped to whichever domain/version you're already
looking at (`/validate?domain=rail&status=current`), so if that domain
already has SHACL files published, they're pre-selected immediately —
satisfying "wo im entsprechenden Ordner ein oder mehrere SHACL existieren,
kann gezielt (nur) mit denen validiert werden" without a separate lookup
step.

**Built to be extractable.** All of the actual SHACL logic — RDF parsing,
the `rdf-validate-shacl` wrapper, shape inference, domain detection —
lives in `src/validator-core/`, which has **zero imports from the rest of
this app** (only `n3`, `jsonld`, `rdf-validate-shacl`, `@rdfjs/dataset`).
See `src/validator-core/README.md` for the exact steps to copy that
folder into a standalone project. Only the thin glue layer
(`src/lib/shaclAdapter.ts`, which knows about the GS1 manifest) and the
React UI (`src/pages/ValidatePage.tsx`, `src/components/validator/*`)
are app-specific and would need to be rewritten for a different host app.
The whole engine (`n3` + `jsonld` + `rdf-validate-shacl`, ~200KB gzipped)
is lazy-loaded — `App.tsx` code-splits `/validate` behind `React.lazy`, so
it never loads for anyone just browsing ontologies.

**Resolving remote `@context` URLs reliably.** Real-world documents (e.g.
EPCIS events) reference their own domain's `@context` by its public URL
(`https://ref.gs1.ch/voc/rail/rail-context.jsonld`), and often a
*further* external context on top of that (e.g. GS1's own
`https://ref.gs1.org/standards/epcis/epcis-context.jsonld`). Fetching
either client-side depends on the target host being reachable *and*
setting `Access-Control-Allow-Origin` — which this app's own resolver
does once its custom domain is live (see below), but which a genuinely
third-party host like `ref.gs1.org` may or may not do at all, regardless
of anything this app controls.

Two layers handle this:
1. `validator-core/rdf.ts::parseJsonLd()` accepts an injectable
   `documentLoader`; `shaclAdapter.ts::buildManifestDocumentLoader()`
   builds one from the manifest's own `url → source` map, so any
   `@context` URL this registry itself publishes resolves straight to
   its known-good GitHub Pages `source` — sidestepping the "is
   ref.gs1.ch live yet" question entirely.
2. For anything **not** in that map (genuinely external references),
   `shaclAdapter.ts::fetchTextWithProxyFallback()` tries a direct browser
   fetch first, and if that fails, retries through this app's own
   `GET /api/proxy?url=...` (`api/src/functions/proxyFetch.js`) — a
   server-side fetch is never subject to browser CORS, so relaying the
   response with `Access-Control-Allow-Origin: *` added lets the browser
   read it regardless of whether the upstream host itself supports CORS.
   The proxy is deliberately narrow (GET only, http/s only, ~10MB body
   cap, no headers/cookies forwarded either direction) to limit its use
   as an open relay — see the doc comment in that file. Both
   `buildManifestDocumentLoader` and `fetchRdfWithContentNegotiation` (the
   URL-input path) use this fallback.

`ValidatePage.tsx` also translates jsonld.js's own opaque loader-failure
error message into a plain-language explanation for the (now rarer) case
where both the direct fetch and the proxy fail. validator-core stays
app-agnostic throughout — it only knows "an optional loader function",
never anything about the GS1 manifest or this app's own proxy endpoint.

## 3. Generic JSON-LD rendering, like schema.org's term pages

`src/lib/vocabParser.ts` renders **any** JSON-LD vocabulary/ontology file
without per-vocabulary configuration — the same way schema.org's term
pages work off one generic template. It was written against, and unit
tested against (`src/lib/__tests__/vocabParser.test.ts`), the **real**
`gs1RailVoc.jsonld` payload, and correctly handles:

- `@graph`-wrapped documents
- multi-language literals in every JSON-LD form: `{"@language":"en","@value":"…"}`
  objects (also as arrays) and **language maps** (`"label": {"en": "…", "de": "…"}`,
  i.e. terms defined with `"@container": "@language"`) — all translations of
  `rdfs:label` / `skos:prefLabel` / `dct:title` and `rdfs:comment` /
  `skos:definition` / `dct:description` are kept (`VocabTerm.labels` /
  `descriptions`, keyed by lower-cased BCP 47 tag; untagged text under `und`)
- predicates written as a CURIE (`rdfs:label`), as the **compact term of a
  remote `@context`** (`label`, `comment`, `title`, `description`, `subClassOf`,
  `domain`, `range`, `inScheme`, `isDefinedBy`, `usedWithLinkType`,
  `termStatus`, `versionInfo`, `created`, `license`, `seeAlso`) or fully
  expanded — each is declared once in `vocabParser.ts` (`keyAliases()`) and
  always surfaced under its canonical CURIE, so `domain` and `rdfs:domain`
  end up in the same place (`VocabTerm.relations["rdfs:domain"]`)
- both array and single-value `@type`
- compact IRIs / CURIEs (`"rail:geo"`) expanded to full IRIs using the
  document's own inline `@context` prefix definitions — **without**
  fetching any remote `@context` URL, so the app keeps working even if
  `ref.gs1.org` or another upstream context host is slow or unreachable
- the GS1-specific `sw:term_status` extension (`stable` / `deprecated` / …),
  surfaced as a badge on term cards and detail pages
- per-term `owl:versionInfo`, `dct:created` and `dct:license`, shown on the
  term page; relation IRIs (sub-class of, domain, range, in scheme, defined
  by, used with link type, see also) are labelled readably and linked where
  a definition page can be derived
- separating the ontology/vocabulary header node (`voaf:Vocabulary` /
  `owl:Ontology`, i.e. the file's own title/version/license) from the
  browsable terms it contains

Run the parser tests any time you point the app at a new/unfamiliar
vocabulary shape:

```bash
npm run test
```

---

## 4. Cross-sector / cross-domain term usage

`buildCrossReferenceIndex()` in `src/lib/registryClient.ts` indexes every
loaded term by its expanded IRI across domains; `SearchPage` and
`TermRow` use it to show "Also used in rail, bearing" badges. This is
exhaustive once a domain's vocabulary has been loaded during the current
session (search loads everything up front); the single-term detail page
only checks domains already warmed in the query cache, to avoid an eager
fan-out fetch of every published vocabulary on every term view. If your
registry grows large, the cheapest fix is to add an optional `usedIn:
string[]` field per term to the manifest (or to the vocab files
themselves) so this becomes free — that's a natural extension point, not
a redesign.

---

## 5. i18n — ready to translate, English-only today

Every user-facing string goes through `useTranslation()` — there is no
hard-coded UI text in JSX. Namespaces:

| Namespace  | Contents                                             |
|------------|-------------------------------------------------------|
| `common`   | chrome, navigation, actions, term/domain/sector labels |
| `sectors`  | all 21 GS1 Section A–U labels                         |
| `registry` | artifact-kind labels, example domain names             |
| `errors`   | fetch/negotiation/not-found messaging                 |

Adding a language later is: drop `public/locales/<lng>/*.json` files with
the same keys, add the code to `SUPPORTED_LANGUAGES` in `src/config/env.ts`.
No component changes required.

**Vocabulary content is translated independently of the UI.** Labels and
definitions are shown in the reader's language wherever the vocabulary
provides it, even though the UI itself is English-only. The language is
chosen, in this order, from:

1. `?lng=de` in the URL (set by the *Definition language* picker on the
   domain and term pages; carried along when navigating from a term list to a
   term page, so a shared link keeps its language);
2. the browser's language preference list (`navigator.languages`);
3. English, then untagged text, then whatever is available.

A regional preference matches its base language and vice versa (`de-CH` ↔ `de`).
The term page additionally lists **every** translation side by side
(*Translations* table), search matches labels/definitions in all languages,
and the version-compare view reports a changed translation even when the
English text is identical. The logic lives in `src/lib/localized.ts`
(`pickLocalized`, `localizeTerm`) and `src/hooks/useContentLanguage.ts`.

Publish translations as language maps (`"label": {"en": "…", "de": "…"}`) or
as `{"@language","@value"}` literals — see section 3.

---

## 6. Security

- Strict `Content-Security-Policy` (script-src 'self', no inline scripts,
  `connect-src` scoped to `self` + the GitHub Pages definitions host, plus
  `raw.githubusercontent.com` for the graph viewer's external vocabularies),
  `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`,
  cross-origin isolation headers — see `globalHeaders` in
  `staticwebapp.config.json` (and the `<meta http-equiv>` fallback in
  `index.html` for direct file previews).
- No secrets, tokens, or write access anywhere in the client or the
  resolver Function — everything is read-only `fetch()` of public JSON-LD.
- The resolver Function validates and only ever redirects to URLs it read
  out of the manifest itself (never out of user-controlled input), so it
  can't be used as an open redirect.
- Dependencies are pinned to current major versions of actively
  maintained, widely used libraries (React, Vite, TanStack Query,
  i18next, react-router, Fuse.js) with no build step running third-party
  code beyond the standard Vite/TS toolchain.

---

## 7. Local development

```bash
npm install
cp .env.example .env.local   # point at your manifest, or leave the defaults
npm run dev
```

By default `VITE_DEFINITIONS_BASE_URL` points at
`https://gs1-switzerland.github.io/WebOntology`, so once `registry/manifest.jsonld`
is published there, `npm run dev` renders the live registry with no
further configuration. Until then, point `VITE_MANIFEST_PATH` at
`/sample-manifest.json` (served from this app's own `public/` folder) to
develop against the worked example.

```bash
npm run build     # production build (tsc -b && vite build) → dist/
npm run test      # vitest — includes the real-vocabulary parser tests
npm run lint       # eslint
```

To run the resolver Function locally (requires the Azure Functions Core
Tools and the Static Web Apps CLI):

```bash
cd api && npm install && npm start  # func start, http://localhost:7071
# in another terminal, from the project root:
npx @azure/static-web-apps-cli start dist --api-location api
```

`resolve.js` serves the SPA shell for text/html requests from a copy
embedded directly in `api/src/lib/shell.js` — see "Maintaining the API's
SPA shell" below for when and how to update it.

### Maintaining the API's SPA shell

`api/src/lib/shell.js` has a copy of `dist/index.html` embedded as a
string literal, committed straight into the file rather than generated
fresh on every deploy (see that file's own comment for why: two CI-time
generation approaches were tried and both failed silently in production).
`index.html` itself rarely changes — it's just the SPA's bootstrap shell
(title, meta tags, script/style tags), not per-domain or per-term
content — so this only needs regenerating when you actually touch it, or
touch anything under `src/config/env.ts`'s environment variables:

```bash
# Use the SAME values as vars.DEFINITIONS_BASE_URL / vars.MANIFEST_PATH /
# vars.RESOLVER_HOST in the repo's Settings → Secrets and variables →
# Actions → Variables — NOT just the .env.example defaults. This matters:
# those values get compiled directly into the JS bundle, so a different
# value changes the bundle's content and therefore its content-hashed
# filename (e.g. index-DlNwAQuP.js). If the shell embedded here
# references a filename that this workflow's own build never actually
# produces, the browser 404s loading it, Azure's fallback serves it the
# HTML shell instead, and the app fails to mount silently — a blank page
# with no server-side error, only visible in the browser console. This
# bit us once already; the "Verify the API's embedded SPA shell matches
# this build's assets" CI step now catches it, but regenerate with the
# right values in the first place to avoid the round-trip.
VITE_DEFINITIONS_BASE_URL=<same as vars.DEFINITIONS_BASE_URL> \
VITE_MANIFEST_PATH=<same as vars.MANIFEST_PATH> \
VITE_RESOLVER_HOST=<same as vars.RESOLVER_HOST> \
  npm run build                       # rebuilds dist/index.html with the right env baked in
node scripts/generate-app-shell.mjs   # splices it into api/src/lib/shell.js
git diff api/src/lib/shell.js         # review, then commit as part of your change
```

CI has a guard step that fails the build if `shell.js` still has its
placeholder, or if any asset it references doesn't actually exist in
that run's own freshly-built `dist/` — but it does **not** regenerate the
shell itself. The committed content is what actually deploys.

---

## 8. Deploying to Azure

1. Create an **Azure Static Web Apps** resource (Standard or higher plan
   if you need a Function backend, which this does).
2. Connect it to your GitHub repo — Azure will offer to commit a workflow
   file; replace it with (or diff it against)
   `.github/workflows/azure-static-web-apps.yml`, which already points
   `app_location` at the repo root, `api_location` at `api/`, and
   `output_location` at `dist/`.
3. In the Static Web App's **Configuration**, set application settings
   (used by the Function at runtime):
   - `DEFINITIONS_BASE_URL` — e.g. `https://gs1-switzerland.github.io/WebOntology`
   - `MANIFEST_PATH` — e.g. `registry/manifest.jsonld`
4. In the repo's **Actions variables** (`vars`), set the matching
   `VITE_*` build-time variables so the client build and the Function
   agree on the same source. In GitHub: *Settings → Secrets and
   variables → Actions → Variables*.
5. Add a custom domain (e.g. `ref.gs1.ch`) to the Static Web App
   and point its DNS per Azure's instructions. Content negotiation and
   303 redirects work identically on the custom domain, since the
   resolver Function reads the request's `Host` header rather than
   assuming the `*.azurestaticapps.net` hostname.
6. Push to `main`. The included staging-slot pattern in the workflow
   (pull-request preview environments) mirrors the JSON-LD "staging vs
   current" distinction described in the brief, so you can preview a
   registry UI change and a staging vocabulary version side by side
   before promoting either.

### ⚠️ If you customize the deploy workflow (`app_location`, `skip_app_build`, a separate pre-build step, …)

`staticwebapp.config.json` — the file that wires `/*` to the resolver
Function, sets security headers, MIME types, everything in §1–§2i above —
**only takes effect if it ends up inside the folder Azure actually
deploys.** With the included workflow (`app_location: "/"`,
`output_location: "dist"`, Azure runs the build itself), Azure finds it
at the app source root automatically. But if your workflow instead
pre-builds with its own `npm run build` step and then points
`Azure/static-web-apps-deploy` at `app_location: dist` with
`skip_app_build: true` (a common pattern when a workflow builds and
deploys in one job), **Azure only ever sees the contents of `dist/`** —
and `staticwebapp.config.json` at the repo root is never part of that
folder. Without it, there is no `/*` → `/api/resolve` rewrite at all: the
resolver Function is simply never invoked, and every resolver/artifact
URL 404s with Azure's own generic error page (`Content-Type: text/html`,
no JSON error body — a tell that the Function was never reached, since
`resolve.js` never returns a bare `text/html` 404 without either the
app shell or a `jsonBody`).

The fix already in this repo: `public/staticwebapp.config.json` is a
second copy, kept in sync with the root one — Vite copies everything
under `public/` verbatim into `dist/` on every build, so it survives
*any* deploy workflow shape, custom or not. If you edit routing rules,
**edit both copies** (or symlink one to the other) until/unless you
consolidate your deploy workflow to always build via Azure/Oryx from the
repo root instead.

---

## 9. What's deliberately out of scope / next steps

- **Per-term dereferencing**: the resolver currently redirects RDF
  clients to `<vocabulary-artifact-url>#<term>`. If your repository
  instead publishes one file per term, swap that one line in
  `api/src/functions/resolve.js` (`MEDIA_TYPE_TO_KIND` / the `location`
  computation) for a manifest-driven per-term URL lookup.
- **Full JSON-LD expansion** (via `jsonld.js` and remote `@context`
  fetching) was deliberately avoided at runtime in favour of a small,
  dependency-free inline-`@context` prefix expander — it's faster, has no
  network dependency on third-party context hosts, and is sufficient for
  human-readable rendering. If you later need fully spec-compliant
  expansion (e.g. to validate SHACL shapes client-side), add `jsonld.js`
  back as a dependency and call it only where exact RDF semantics matter.
- **SSR/prerendering** for SEO of individual term pages isn't included;
  the resolver's app-shell response already gives crawlers a stable
  `200 text/html` at the canonical URL, and a static prerender pass (e.g.
  via `vite-plugin-ssg` reading the same manifest) is a reasonable
  follow-up once the term count is large enough to matter for indexing.
