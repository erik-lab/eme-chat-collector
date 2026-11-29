/**
 * Where does ChatGPT keep a project's NAME?
 *
 * Paste into the devtools console on chatgpt.com.
 *
 * Projects collect correctly and group correctly; what is missing is the
 * label. The facet shows `g-p-67f29a09 [ChatGPT] (18)` where it should show
 * a name, which means the adapter's guess at the field is wrong.
 *
 * It was a guess on purpose — `display.name`, then `name`, `display_name`,
 * `title` — and guessing was acceptable there and nowhere else in that
 * adapter, because being wrong costs a label rather than a conversation.
 * This is the cheap way to stop guessing.
 *
 * Prints KEY NAMES and short value previews, so you can see which field
 * holds the name without dumping the whole record.
 */
(async () => {
  const log = (...a) => console.log("[probe]", ...a);

  // The bearer token, which the first version of this probe forgot. Cookies
  // alone get a 401 from this endpoint, the same trap the adapter is built
  // around for the conversations API — and omitting it made the probe
  // report a failure that was its own.
  const session = await (await fetch("/api/auth/session", { credentials: "include" })).json();
  if (!session.accessToken) return log("auth: NO TOKEN — sign in and retry");
  const auth = {
    Accept: "application/json",
    Authorization: `Bearer ${session.accessToken}`,
  };

  // The parameters the web app itself sends. limit=100 with no owned_only
  // returns 422, which is how the adapter's lookup had been failing.
  const url =
    "/backend-api/gizmos/snorlax/sidebar?conversations_per_gizmo=0&limit=50&owned_only=false";
  const r = await fetch(url, { credentials: "include", headers: auth });
  log("sidebar status:", r.status, "(same URL and auth the adapter uses)");
  if (!r.ok) {
    return log("the lookup itself is failing — that alone explains the missing names");
  }

  const body = await r.json();
  const items = body?.items ?? [];
  log("items:", items.length, "| top-level keys:", Object.keys(body ?? {}));
  // Five with a cursor would mean the adapter sees only the first page, and
  // a project further down never gets a name however right the field is.
  log("cursor:", body?.cursor ? "present — THERE ARE MORE PAGES" : "none — this is all of them");
  if (!items.length) return log("no items — nothing to read a name from");

  log(
    "project ids on this page:",
    items
      .map((i) => String((i.gizmo ?? i).id ?? ""))
      .filter((id) => id.startsWith("g-p-"))
      .map((id) => id.slice(0, 12))
      .join(", "),
  );
  log("   → compare against the ids the facets probe showed unnamed");

  // Only projects. `g-` without `g-p-` is a custom GPT, a different thing.
  const projects = items.filter((i) => String((i.gizmo ?? i).id ?? "").startsWith("g-p-"));
  log("of which projects:", projects.length);
  const entry = projects[0] ?? items[0];
  const gizmo = entry.gizmo ?? entry;

  log("entry keys:", Object.keys(entry));
  log("gizmo.id:", gizmo.id);

  /** Every string in the record, by path, truncated. */
  const strings = [];
  const walk = (value, path, depth) => {
    if (depth > 3 || value == null) return;
    if (typeof value === "string") {
      if (value.trim() && value.length < 120) strings.push([path, value.slice(0, 60)]);
      return;
    }
    if (typeof value !== "object" || Array.isArray(value)) return;
    for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k, depth + 1);
  };
  walk(gizmo, "gizmo", 0);

  log("short string fields, which is where a name will be:");
  for (const [path, value] of strings) log(`   ${path} = ${JSON.stringify(value)}`);

  log("");
  log("WANTED: the path whose value is the project's name as you see it in");
  log("the sidebar. Paste the list back and that is the one line to change.");
})();
