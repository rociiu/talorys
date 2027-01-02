import assert from "node:assert/strict";

// No chat turns, external integrations or inference requests.
export async function seedUpgrade(call, version) {
  async function json(path, method = "GET", data) {
    const res = await call("/api/" + path, { method, body: JSON.stringify(data) });
    assert.ok(res.ok, `${method} ${path} returned ${res.status}`);
    return res.json();
  }
  const entries = [
    ["projects", "project", { name: "Release upgrade" }],
    ["notes", "note", { title: "Upgrade note", content: "Preserve this text" }],
    ["tasks", "task", { title: "Pre-upgrade task" }],
    ["conversations", "conversation", { title: "Upgrade conversation" }],
    ["memories", "memory", { content: "My favorite color is green." }],
  ];
  const rows = [];
  for (const [path, key, input] of entries) {
    const row = (await json(path, "POST", input))[key];
    assert.ok(row.id);
    rows.push({ path, key, input, id: row.id });
  }
  const settings = { agentName: "Upgrade test", theme: "dark", timezone: "Europe/Paris" };
  if (!["0.1.7", "0.1.8"].includes(version)) settings.webSearch = { provider: "youcom", policy: "approve" };
  await json("settings", "PATCH", settings);
  return async () => {
    assert.equal((await json("auth/session")).authenticated, true, "Original session expired");
    for (const { path, key, input, id } of rows) {
      const row = (await json(path + "/" + id))[key];
      assert.equal(row.id, id);
      for (const [field, value] of Object.entries(input)) assert.equal(row[field], value);
    }
    const current = (await json("settings")).settings;
    for (const [key, value] of Object.entries(settings)) {
      if (key === "webSearch") {
        assert.equal(current.webSearch.provider, value.provider);
        assert.equal(current.webSearch.policy, value.policy);
      } else assert.equal(current[key], value);
    }
    const { task } = await json("tasks", "POST", { title: "After upgrade" });
    const path = "tasks/" + task.id;
    assert.equal((await json(path, "PATCH", { title: "Changed" })).task.title, "Changed");
    await json(path, "DELETE");
  };
}
