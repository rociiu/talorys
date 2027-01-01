// Only the manifest from this run's fresh temporary directory is eligible.
export function cleanupPlan(manifest, account) {
  const id = manifest.installation_id;
  if (!account || manifest.account_id !== account || !/^[a-z][a-z0-9]{7}$/.test(id ?? "") || !Array.isArray(manifest.steps)) {
    throw new Error("Unexpected smoke installation identity. Inspect the manifest manually.");
  }
  const prefix = `talorys-${id}`;
  const entries = [
    ["pages", manifest.pages_project_name, `${prefix}-web`, ["pages", "project", "delete"]],
    ["worker", manifest.worker_name, `${prefix}-agent`, ["delete"]],
  ];
  if (manifest.files) entries.push(["r2-bucket", manifest.files.bucket_name, `${prefix}-files`, ["r2", "bucket", "delete"]]);
  return entries.map(([step, name, expected, command]) => {
    if (name !== expected) throw new Error("Unexpected resource name. Inspect the manifest manually.");
    const confirmed = manifest.steps.includes(step) && (step !== "r2-bucket" || manifest.files.provisioned === true);
    return { confirmed, args: [...command, name] };
  });
}

export function cleanup(plan, run, log) {
  let complete = true;
  for (const { confirmed, args } of plan) {
    if (confirmed && run?.(args)) continue;
    complete = false;
    log(`${confirmed ? "Remove" : "Verify ownership and existence before removing"} with npx wrangler ${args.join(" ")}`);
  }
  return complete;
}
