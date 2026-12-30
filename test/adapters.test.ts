// adapters.test.ts — node:test fixtures for decode(). Run: node --test
import assert from "node:assert/strict";
import { test } from "node:test";
import { decode } from "../src/adapters.ts";

const GITHUB = {
  id: 1296269,
  name: "Hello-World",
  full_name: "octocat/Hello-World",
  html_url: "https://github.com/octocat/Hello-World",
  description: "My first repository",
};

const YOUTUBE = {
  items: [
    {
      id: "UCuAXFkgsw1L7xaCfnd5JJOw",
      snippet: {
        title: "Rick Astley",
        description: "Official YouTube channel.",
        customUrl: "@rickastleyofficial",
      },
    },
  ],
};

const INSTAGRAM = {
  id: "17841400008460056",
  username: "instagram",
  name: "Instagram",
  biography: "Bringing you closer to the people and things you love.",
};

const TIKTOK = {
  data: {
    user: {
      open_id: "open_id_7f2c",
      display_name: "TikTok Developers",
      bio_description: "Building on TikTok.",
      profile_deep_link: "https://www.tiktok.com/@tiktokdevelopers",
    },
  },
  error: { code: "ok", message: "" },
};

const TELEGRAM = {
  ok: true,
  result: {
    id: 42,
    first_name: "Sync",
    last_name: "Bot",
    username: "syncparse_bot",
    description: "Read-only public profile sync bot.",
  },
};

const valid = [
  ["github", GITHUB, "1296269", {
    name: "Hello-World",
    fields: {
      handle: "octocat/Hello-World",
      url: "https://github.com/octocat/Hello-World",
      description: "My first repository",
    },
  }],
  ["youtube", YOUTUBE, "UCuAXFkgsw1L7xaCfnd5JJOw", {
    name: "Rick Astley",
    fields: {
      handle: "@rickastleyofficial",
      url: "https://www.youtube.com/channel/UCuAXFkgsw1L7xaCfnd5JJOw",
      description: "Official YouTube channel.",
    },
  }],
  ["instagram", INSTAGRAM, "17841400008460056", {
    name: "Instagram",
    fields: {
      handle: "instagram",
      url: "https://www.instagram.com/instagram/",
      description: "Bringing you closer to the people and things you love.",
    },
  }],
  ["tiktok", TIKTOK, "open_id_7f2c", {
    name: "TikTok Developers",
    fields: {
      url: "https://www.tiktok.com/@tiktokdevelopers",
      description: "Building on TikTok.",
    },
  }],
  ["telegram", TELEGRAM, "42", {
    name: "Sync Bot",
    fields: {
      handle: "syncparse_bot",
      url: "https://t.me/syncparse_bot",
      description: "Read-only public profile sync bot.",
    },
  }],
] as const;

for (const [provider, payload, id, expected] of valid) {
  test(`${provider}: valid payload decodes to whitelisted fields`, () => {
    assert.deepEqual(decode(provider, payload, id), expected);
  });
  test(`${provider}: wrong id is rejected`, () => {
    assert.throws(() => decode(provider, payload, `wrong-${id}`), /does not match expected/);
  });
}

const rejected: Array<[string, unknown, string]> = [
  ["github", { message: "Not Found", documentation_url: "https://docs.github.com" }, "1296269"],
  ["github", { id: 1296269 }, "1296269"],
  ["github", null, "1296269"],
  ["youtube", { error: { code: 403, message: "quotaExceeded", errors: [] } }, "UCuAXFkgsw1L7xaCfnd5JJOw"],
  ["youtube", { items: [] }, "UCuAXFkgsw1L7xaCfnd5JJOw"],
  ["youtube", { items: [{ id: "UCuAXFkgsw1L7xaCfnd5JJOw" }] }, "UCuAXFkgsw1L7xaCfnd5JJOw"],
  ["instagram", { error: { message: "Invalid OAuth token", type: "OAuthException", code: 190 } }, "17841400008460056"],
  ["instagram", { username: "instagram" }, "17841400008460056"],
  ["tiktok", { data: {}, error: { code: "invalid_params", message: "open_id not found" } }, "open_id_7f2c"],
  ["tiktok", { data: { user: { display_name: "X" } }, error: { code: "ok" } }, "open_id_7f2c"],
  ["telegram", { ok: false, error_code: 401, description: "Unauthorized" }, "42"],
  ["mastodon", GITHUB, "1296269"],
];

for (const [provider, payload, id] of rejected) {
  test(`${provider}: error/malformed payload is rejected`, () => {
    assert.throws(() => decode(provider, payload, id));
  });
}

test("long values are clipped to 300 chars", () => {
  const out = decode("github", { ...GITHUB, description: "x".repeat(500) }, "1296269");
  assert.equal(out.fields.description, "x".repeat(300));
});

test("empty optional field is omitted", () => {
  const out = decode("github", { ...GITHUB, description: "" }, "1296269");
  assert.ok(!("description" in out.fields));
});
