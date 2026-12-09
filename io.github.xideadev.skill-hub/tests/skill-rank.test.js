"use strict";

/** Opt-in ranker and gate: tokenising, BM25, RRF, gating, refs, cache. */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const rank = require("../src/skill-rank.js");
const { gate, RELATIVE_FLOOR } = require("../src/skill-gate.js");

const DOCS = [
  {
    id: "deploy",
    path: "/skills/deploy/SKILL.md",
    name: "deploy-staging",
    description: "Deploy the service to the staging cluster and verify health.",
    body: "Run the deploy script, then check the health endpoint and the rollout status.",
  },
  {
    id: "theme",
    path: "/skills/theme/SKILL.md",
    name: "theme-polish",
    description: "Tune colours, spacing and typography for a marketing page.",
    body: "Pick a palette, set the type scale, and check contrast on every surface.",
  },
  {
    id: "migrate",
    path: "/skills/migrate/SKILL.md",
    name: "database-migrations",
    description: "Write expand/contract migrations and resumable backfills.",
    body: "Split the change into expand and contract steps; batch the backfill and bound the locks.",
  },
];

describe("tokenize", () => {
  it("splits camelCase, snake_case and drops stopwords", () => {
    assert.equal(rank.tokenize("deployStagingCluster").includes("staging"), true);
    assert.deepEqual(rank.tokenize("database_migrations").sort(), ["database", "migrations"]);
    assert.equal(rank.tokenize("the use of it").length, 0, "all stopwords");
    assert.equal(rank.tokenize("HTTPServer").includes("http"), true);
    assert.deepEqual(rank.tokenize("检查部署").sort(), ["查部", "检查", "部署"], "CJK becomes bigrams");
    assert.deepEqual(rank.tokenize(""), []);
  });
});

describe("bm25", () => {
  it("ranks the relevant document first and returns nothing for an empty query", () => {
    const index = rank.buildIndex(DOCS);
    const hits = rank.bm25(index, "deploy staging cluster", "description");
    assert.equal(hits[0].id, "deploy");
    assert.deepEqual(rank.bm25(index, "", "description"), []);
    assert.deepEqual(rank.bm25(rank.buildIndex([]), "deploy", "description"), []);
  });

  it("ignores documents without an id", () => {
    const index = rank.buildIndex([...DOCS, { name: "nameless", description: "deploy" }]);
    assert.equal(index.n, 3);
  });
});

describe("reciprocal rank fusion", () => {
  it("fuses by position and breaks ties by id", () => {
    const fused = rank.rrf([
      [{ id: "a" }, { id: "b" }],
      [{ id: "b" }, { id: "c" }],
    ]);
    assert.deepEqual(fused.map((entry) => entry.id), ["b", "a", "c"]);

    const tie = rank.rrf([[{ id: "z" }], [{ id: "y" }]]);
    assert.deepEqual(tie.map((entry) => entry.id), ["y", "z"]);
  });

  it("a smaller k sharpens the top position", () => {
    const lists = [[{ id: "a" }, { id: "b" }]];
    assert.ok(rank.rrf(lists, { k: 1 })[0].score > rank.rrf(lists, { k: 60 })[0].score);
  });
});

describe("rankSkills", () => {
  it("puts the deploy skill first and never returns more than the limit", () => {
    const ranked = rank.rankSkills(DOCS, "how do I deploy staging", { limit: 2 });
    assert.equal(ranked[0].id, "deploy");
    assert.ok(ranked.length >= 1 && ranked.length <= 2);
    assert.equal(ranked[0].path, "/skills/deploy/SKILL.md");

    const wide = rank.rankSkills(DOCS, "deploy staging cluster migrations palette", { limit: 2 });
    assert.equal(wide.length, 2, "the limit is respected when several documents match");
  });

  it("returns an empty list for queries with no overlap and never throws on junk", () => {
    assert.deepEqual(rank.rankSkills(DOCS, "zebra banjo"), []);
    assert.doesNotThrow(() => rank.rankSkills([null, {}, { id: "x" }], "deploy"));
  });
});

describe("gate", () => {
  const candidates = [
    { id: "deploy", name: "deploy-staging", description: "deploy the service", score: 1 },
    { id: "theme", name: "theme-polish", description: "colours and type", score: 0.1 },
    { id: "migrate", name: "database-migrations", description: "migrations", score: 0.9 },
  ];

  it("keeps only what clears the relative floor and the token overlap", () => {
    const kept = gate(candidates, "deploy the service", { maxSelect: 2 });
    assert.deepEqual(kept.map((entry) => entry.id), ["deploy"]);
  });

  it("never exceeds maxSelect", () => {
    const wide = candidates.map((entry, i) => ({ ...entry, description: "deploy migrations", score: 1 - i * 0.01 }));
    assert.equal(gate(wide, "deploy migrations", { maxSelect: 1 }).length, 1);
  });

  it("can return nothing: no query, no score, or nothing above the bar", () => {
    assert.deepEqual(gate(candidates, "", {}), []);
    assert.deepEqual(gate([{ id: "x", score: 0 }], "deploy", {}), []);
    assert.deepEqual(gate([], "deploy", {}), []);
    assert.equal(RELATIVE_FLOOR, 0.4);
  });
});

describe("resolveRefs", () => {
  it("rewrites {baseDir} and reports what is missing", () => {
    const doc = { body: "Read {baseDir}/references/guide.md and scripts/run.sh, then assets/logo.png." };
    const result = rank.resolveRefs(doc, {
      baseDir: "/skills/x",
      exists: (p) => p === "/skills/x/references/guide.md",
    });
    assert.deepEqual(result.resolved.map((entry) => entry.resolved), ["/skills/x/references/guide.md"]);
    assert.deepEqual(result.missing.map((entry) => entry.ref), ["scripts/run.sh", "assets/logo.png"]);
  });
});

describe("createIndexCache", () => {
  it("evicts least recently used entries and does not rebuild twice", () => {
    const cache = rank.createIndexCache({ maxEntries: 2 });
    let builds = 0;
    const build = () => {
      builds += 1;
      return { built: builds };
    };
    cache.get("a", build);
    cache.get("a", build);
    assert.equal(builds, 1, "cached value reused");
    cache.get("b", build);
    cache.get("c", build);
    assert.equal(cache.size(), 2);
    assert.equal(cache.has("a"), false, "oldest evicted");
  });
});

describe("absolute relevance", () => {
  const top = (query, docs, options) => rank.absoluteScore(query, docs, options)[0];

  it("scores an on-topic query well above the floor and an off-topic one near zero", () => {
    const onTopic = top("how do I deploy staging", DOCS);
    assert.equal(onTopic.id, "deploy");
    assert.ok(onTopic.relevance > rank.DEFAULTS.relevanceFloor, `${onTopic.relevance} > floor`);
    assert.equal(rank.isRelevant(onTopic), true);
    assert.equal(rank.isRelevant(onTopic.relevance), true);

    // Same corpus, a query about nothing in it: every candidate scores 0, so a
    // router can say "nothing here is about this turn" instead of ranking noise.
    const offTopic = rank.absoluteScore("zebra banjo", DOCS);
    assert.equal(offTopic.length, 3);
    assert.deepEqual(offTopic.map((entry) => entry.relevance), [0, 0, 0]);
    assert.equal(rank.isRelevant(offTopic[0]), false);
  });

  it("is bounded per document and does not throw when nothing matches", () => {
    const one = rank.absoluteScore("deploy staging cluster", [DOCS[0]]);
    assert.equal(one.length, 1);
    assert.ok(one[0].relevance > 0 && one[0].relevance <= 1, `${one[0].relevance} is in 0..1`);
    assert.equal(rank.absoluteScore("zebra", [DOCS[0]])[0].relevance, 0);

    assert.deepEqual(rank.absoluteScore("zebra banjo", DOCS), [
      { id: "deploy", relevance: 0 },
      { id: "migrate", relevance: 0 },
      { id: "theme", relevance: 0 },
    ], "nothing matching is 0, not an error");
    assert.deepEqual(rank.absoluteScore("", DOCS).map((entry) => entry.relevance), [0, 0, 0]);
    assert.deepEqual(rank.absoluteScore("deploy", []), []);
    assert.deepEqual(rank.absoluteScore("deploy", [null, {}, { id: "x" }]), [{ id: "x", relevance: 0 }]);
    assert.doesNotThrow(() => rank.absoluteScore(undefined, undefined));
  });

  it("is deterministic and unaffected by document order for the same corpus", () => {
    const once = rank.absoluteScore("deploy staging cluster", DOCS);
    const twice = rank.absoluteScore("deploy staging cluster", DOCS);
    assert.deepEqual(twice, once);

    const reversed = rank.absoluteScore("deploy staging cluster", [...DOCS].reverse());
    assert.deepEqual(
      reversed.map((entry) => entry.id),
      once.map((entry) => entry.id),
      "same order, same scores: the sort is total",
    );
    assert.deepEqual(reversed.map((entry) => entry.relevance), once.map((entry) => entry.relevance));
  });

  it("rides alongside RRF without changing its order", () => {
    const plain = rank.rankSkills(DOCS, "how do I deploy staging", { limit: 2 });
    const scored = rank.rankSkills(DOCS, "how do I deploy staging", { limit: 2, absolute: true });

    assert.deepEqual(scored.map((hit) => hit.id), plain.map((hit) => hit.id), "order is still RRF's");
    assert.deepEqual(scored.map((hit) => hit.score), plain.map((hit) => hit.score), "fused score unchanged");
    assert.equal(typeof scored[0].relevance, "number");
    assert.ok(scored[0].relevance > rank.DEFAULTS.relevanceFloor);

    const withHits = rank.rankSkills(DOCS, "how do I deploy staging", { limit: 2 });
    assert.equal("relevance" in withHits[0], false, "opt-in only");
    assert.equal(rank.DEFAULTS.relevanceFloor, 0.15);
    assert.equal(rank.isRelevant({ relevance: 0.9 }), true);
    assert.equal(rank.isRelevant({ relevance: 0.01 }), false);
    assert.equal(rank.isRelevant({ score: 0.99 }), false, "the fused score is not a relevance");
    assert.equal(rank.isRelevant(null), false);
  });
});


it("preserves non-Latin words and accent-folded Latin queries", () => {
  assert.ok(rank.tokenize("déploiement").includes("deploiement"));
  assert.ok(rank.tokenize("تجارت").includes("تجارت"));
  assert.ok(rank.tokenize("развертывание").includes("развертывание"));
});
