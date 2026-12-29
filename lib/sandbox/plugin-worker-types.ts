export interface ExtensionWorkerToolInfo {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  promptSnippet?: string;
  promptGuidelines?: string[];
  exposure?: string;
  namespace?: unknown;
  annotations?: unknown;
  defaultActive?: boolean;
  loadMode?: string;
  hostOwned?: boolean;
  sourceInfo?: { path?: string; source?: string; scope?: string; origin?: string };
}
