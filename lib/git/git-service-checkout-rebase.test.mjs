import { scrubGitShimFromPath } from "../../scripts/test-git.mjs";
scrubGitShimFromPath();

// Runs the TypeScript suite through jiti, like the ported Branchshift tests.
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

await jiti.import("./tests/git-service-checkout-rebase.test.ts");
