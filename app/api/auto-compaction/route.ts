import { NextResponse } from "next/server";
import { isApiRequestAllowed, hasJsonContentType } from "@/lib/request-security";
import { readAutoCompactionConfig, resolveAutoCompactionProjectId, writeAutoCompactionConfig, type AutoCompactionPattern } from "@/lib/auto-compaction";
import { attachSessionProjectInfo, listSessionSummaries, mergeSessionLists } from "@/lib/session-reader";
import { getRpcSessionInfos } from "@/lib/runtime-client";
import { groupByProject } from "@/lib/project-group";
import { getProjectDisplayNames } from "@/lib/project-display";
import { errorMessage } from "@/lib/errors";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  const cwd = new URL(req.url).searchParams.get("cwd") ?? process.cwd();
  const config = readAutoCompactionConfig();
  const currentProject = resolveAutoCompactionProjectId(cwd);

  // Use the same persisted-session catalogue and grouping rule as the sidebar.
  // This keeps the dropdown in sync with every project represented there,
  // rather than only showing projects that already have learned/manual patterns.
  const persistedSessions = await listSessionSummaries();
  // The sidebar also includes sessions that exist only in the live runtime.
  // Include those when available so newly opened projects appear immediately.
  const runtimeSessions = await getRpcSessionInfos()
    .then(attachSessionProjectInfo)
    .catch(() => []);
  const projectGroups = groupByProject(mergeSessionLists(persistedSessions, runtimeSessions));
  const projectRoots = projectGroups.map((group) => group.projectRoot);
  const projectDisplayNames = getProjectDisplayNames(projectRoots);
  const optionsById = new Map<string, { id: string; label: string }>();

  for (const root of projectRoots) {
    const identity = resolveAutoCompactionProjectId(root);
    optionsById.set(identity.id, {
      id: identity.id,
      label: projectDisplayNames.get(root) ?? identity.label,
    });
  }

  // Keep configured projects visible even if they no longer have a session
  // in the sidebar, so their patterns remain editable.
  for (const [id, project] of Object.entries(config.projects)) {
    if (!optionsById.has(id)) optionsById.set(id, { id, label: project.label });
  }

  if (!optionsById.has(currentProject.id)) {
    optionsById.set(currentProject.id, currentProject);
  }

  const projectOptions = [...optionsById.values()];
  return NextResponse.json({ ...config, currentProject, projectOptions });
}
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  try {
    const body: unknown = await req.json(); if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected an object");
    const patch = body as Record<string, unknown>; const config = readAutoCompactionConfig();
    if ("enabled" in patch) { if (typeof patch.enabled !== "boolean") throw new Error("enabled must be a boolean"); config.enabled = patch.enabled; }
    if ("contextThreshold" in patch) { if (typeof patch.contextThreshold !== "number" || !Number.isFinite(patch.contextThreshold) || patch.contextThreshold < 1 || patch.contextThreshold > 100) throw new Error("contextThreshold must be between 1 and 100"); config.contextThreshold = patch.contextThreshold; }
    if ("learningDurationThresholdMs" in patch) { if (typeof patch.learningDurationThresholdMs !== "number" || !Number.isFinite(patch.learningDurationThresholdMs) || patch.learningDurationThresholdMs < 1000) throw new Error("learningDurationThresholdMs must be at least 1000"); config.learningDurationThresholdMs = Math.round(patch.learningDurationThresholdMs); }
    if ("projectId" in patch || "taskPatterns" in patch) {
      if (typeof patch.projectId !== "string" || !patch.projectId.trim() || !Array.isArray(patch.taskPatterns)) throw new Error("projectId and taskPatterns are required");
      if (patch.taskPatterns.length > 100 || patch.taskPatterns.some((item) => !item || typeof item !== "object" || typeof (item as AutoCompactionPattern).value !== "string" || !["manual", "learned"].includes((item as AutoCompactionPattern).source))) throw new Error("Invalid taskPatterns");
      const derivedLabel = patch.projectId.replace(/^remote:https:\/\/github\.com\//, "").replace(/^path:/, "").split("/").slice(-2).join("/");
      const project = config.projects[patch.projectId] ?? { label: derivedLabel, taskPatterns: [] };
      project.taskPatterns = (patch.taskPatterns as AutoCompactionPattern[]).map((item) => ({ value: item.value.trim(), source: item.source })).filter((item) => item.value);
      config.projects[patch.projectId] = project;
    }
    return NextResponse.json(writeAutoCompactionConfig(config));
  } catch (error) { return NextResponse.json({ error: errorMessage(error) }, { status: 400 }); }
}
