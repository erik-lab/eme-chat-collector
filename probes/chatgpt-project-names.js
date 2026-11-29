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
  const r = await fetch(
    "/backend-api/gizmos/snorlax/sidebar?conversations_per_gizmo=0&limit=100",
    { credentials: "include", headers: { Accept: "application/json" } },
  );
  log("sidebar status:", r.status);
  if (!r.ok) {
    return log("the lookup itself is failing — that alone explains the missing names");
  }

  const body = await r.json();
  const items = body?.items ?? [];
  log("items:", items.length, "| top-level keys:", Object.keys(body ?? {}));
  if (!items.length) return log("no items — nothing to read a name from");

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
