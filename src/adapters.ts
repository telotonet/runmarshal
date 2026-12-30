// adapters.ts — READ-ONLY public profile sync decoders.
// Pure TypeScript, Node 24, no dependencies, no network.

export interface Profile {
  name: string;
  fields: Record<string, string>;
}

type Obj = { readonly [key: string]: unknown };

const MAX = 300;

function fail(message: string): never {
  throw new Error(`adapters: ${message}`);
}

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function clip(value: string): string {
  return value.length <= MAX ? value : value.slice(0, MAX);
}

function set(fields: Record<string, string>, key: string, value: string): void {
  if (value !== "") fields[key] = clip(value);
}

function matchId(actual: unknown, expectedId: string, who: string): void {
  if (typeof actual !== "string" && typeof actual !== "number") fail(`${who}: immutable id missing`);
  if (String(actual) !== expectedId) fail(`${who}: id ${String(actual)} does not match expected ${expectedId}`);
}

// github: GET /repos/{owner}/{repo} — immutable id: numeric `id`.
function githubRepo(payload: unknown, expectedId: string): Profile {
  const o = isObj(payload) ? payload : fail("github: payload is not an object");
  if (typeof o.message === "string" && o.id === undefined) fail(`github: ${o.message}`);
  const id = o.id;
  const name = str(o.name);
  const fullName = str(o.full_name);
  const url = str(o.html_url);
  if (typeof id !== "number" || name === "" || fullName === "" || url === "") fail("github: malformed repo payload");
  matchId(id, expectedId, "github");
  const fields: Record<string, string> = {};
  set(fields, "handle", fullName);
  set(fields, "url", url);
  set(fields, "description", str(o.description));
  return { name, fields };
}

// youtube: channels.list part=snippet — immutable id: item `id` (UC…).
function youtubeChannel(payload: unknown, expectedId: string): Profile {
  const o = isObj(payload) ? payload : fail("youtube: payload is not an object");
  const items = o.items;
  if (!Array.isArray(items) || items.length === 0) {
    const err = o.error;
    const msg = isObj(err) ? str(err.message) : "";
    fail(`youtube: ${msg || "error or malformed channels.list payload"}`);
  }
  const item = isObj(items[0]) ? items[0] : fail("youtube: channel item is not an object");
  const snippet = isObj(item.snippet) ? item.snippet : fail("youtube: missing channel snippet");
  matchId(item.id, expectedId, "youtube");
  const name = str(snippet.title);
  if (name === "") fail("youtube: missing snippet.title");
  const fields: Record<string, string> = {};
  set(fields, "handle", str(snippet.customUrl));
  set(fields, "url", `https://www.youtube.com/channel/${expectedId}`);
  set(fields, "description", str(snippet.description));
  return { name, fields };
}

// instagram: GET /{user-id}?fields=... — immutable id: graph `id`.
function instagramUser(payload: unknown, expectedId: string): Profile {
  const o = isObj(payload) ? payload : fail("instagram: payload is not an object");
  const err = o.error;
  if (isObj(err)) fail(`instagram: ${str(err.message) || "graph API error"}`);
  matchId(o.id, expectedId, "instagram");
  const username = str(o.username);
  if (username === "") fail("instagram: missing username");
  const fields: Record<string, string> = {};
  set(fields, "handle", username);
  set(fields, "url", `https://www.instagram.com/${username}/`);
  set(fields, "description", str(o.biography));
  return { name: str(o.name) || username, fields };
}

// tiktok: GET /v2/user/info/ — immutable id: data.user.open_id.
function tiktokUser(payload: unknown, expectedId: string): Profile {
  const o = isObj(payload) ? payload : fail("tiktok: payload is not an object");
  const err = o.error;
  if (isObj(err) && err.code !== "ok") fail(`tiktok: ${str(err.message) || "API error"}`);
  const data = isObj(o.data) ? o.data : fail("tiktok: missing data object");
  const user = isObj(data.user) ? data.user : fail("tiktok: missing data.user object");
  matchId(user.open_id, expectedId, "tiktok");
  const name = str(user.display_name);
  if (name === "") fail("tiktok: missing display_name");
  const fields: Record<string, string> = {};
  set(fields, "url", str(user.profile_deep_link));
  set(fields, "description", str(user.bio_description));
  return { name, fields };
}

// telegram: getMe — immutable id: result.id.
function telegramMe(payload: unknown, expectedId: string): Profile {
  const o = isObj(payload) ? payload : fail("telegram: payload is not an object");
  if (o.ok !== true) fail(`telegram: ${str(o.description) || "request not ok"}`);
  const result = isObj(o.result) ? o.result : fail("telegram: missing result object");
  matchId(result.id, expectedId, "telegram");
  const name = `${str(result.first_name)} ${str(result.last_name)}`.trim();
  if (name === "") fail("telegram: missing first_name");
  const username = str(result.username);
  const fields: Record<string, string> = {};
  if (username !== "") {
    set(fields, "handle", username);
    set(fields, "url", `https://t.me/${username}`);
  }
  set(fields, "description", str(result.description));
  return { name, fields };
}

const decoders: Record<string, ((payload: unknown, expectedId: string) => Profile) | undefined> = {
  github: githubRepo,
  youtube: youtubeChannel,
  instagram: instagramUser,
  tiktok: tiktokUser,
  telegram: telegramMe,
};

export function decode(provider: string, payload: unknown, expectedId: string): Profile {
  if (expectedId === "") fail("expectedId must be a non-empty string");
  const decoder = decoders[provider];
  if (!Object.hasOwn(decoders,provider) || decoder === undefined) fail(`unknown provider "${provider}" (expected github|youtube|instagram|tiktok|telegram)`);
  return decoder(payload, expectedId);
}
