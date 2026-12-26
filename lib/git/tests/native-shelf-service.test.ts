import { scrubGitShimFromPath } from "../../../scripts/test-git.mjs";
scrubGitShimFromPath();

// Ported from Branchshift's src/test/git/nativeShelfService.test.ts: the suites that already
// cover this backend. mocha's global describe/it become node:test imports.
import { describe, it, afterEach } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IndexTransaction } from "../../git/commit/index-transaction.ts";
import type { CommitPathSelection } from "../../git/commit/types.ts";
import { GitExecutor, type GitRunOptions } from "../../git/core/git-executor.ts";
import { GitService } from "../../git/git-service.ts";
import { NativeShelfService } from "../../git/shelf/native-shelf-service.ts";
import { WorkingTreeService } from "../../git/working-tree/working-tree-service.ts";
import { GitTestRepo } from "./git-test-repo.ts";

describe("NativeShelfService", () => {
  const repositories: GitTestRepo[] = [];

  afterEach(async () => {
    await Promise.all(
      repositories
        .splice(0)
        .map((repo) => fs.rm(repo.rootPath, { recursive: true, force: true })),
    );
  });

  async function createRepo(): Promise<GitTestRepo> {
    const repo = await GitTestRepo.create();
    repositories.push(repo);
    return repo;
  }

  async function commitFiles(
    repo: GitTestRepo,
    files: Readonly<Record<string, Buffer | string>>,
  ): Promise<void> {
    for (const [filePath, content] of Object.entries(files)) {
      await repo.writeFile(filePath, content);
    }
    await repo.git("add", "-A");
    await repo.git("commit", "-m", "base");
  }

  function selectedWorkspace(path: string): CommitPathSelection {
    return {
      path,
      includeIndex: false,
      includeWorkingTree: true,
    };
  }

  function service(
    repo: GitTestRepo,
    executor: GitExecutor = repo.executor,
  ): NativeShelfService {
    return new NativeShelfService(
      executor,
      new WorkingTreeService(executor),
      new IndexTransaction(executor),
    );
  }

  async function rawIndex(repo: GitTestRepo): Promise<Buffer> {
    return repo.executor.buffer(["ls-files", "--stage", "-z"]);
  }

  it("preserves unrelated staged content byte-for-byte while shelving a selected workspace file", async () => {
    const repo = await createRepo();
    await commitFiles(repo, {
      "selected.txt": "selected base\n",
      "unrelated.bin": Buffer.from([1, 2, 3, 4]),
    });
    await repo.writeFile("selected.txt", "selected shelf\n");
    const stagedBlob = Buffer.from([0, 255, 7, 8, 9]);
    const workspaceBlob = Buffer.from([4, 3, 2, 1, 0]);
    await repo.writeFile("unrelated.bin", stagedBlob);
    await repo.git("add", "--", "unrelated.bin");
    const indexBefore = await rawIndex(repo);
    await repo.writeFile("unrelated.bin", workspaceBlob);

    const result = await service(repo).create({
      message: "selected",
      selections: [selectedWorkspace("selected.txt")],
    });

    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(await rawIndex(repo), indexBefore);
    assert.deepStrictEqual(
      await repo.executor.buffer(["show", ":unrelated.bin"]),
      stagedBlob,
    );
    assert.deepStrictEqual(
      await fs.readFile(path.join(repo.rootPath, "unrelated.bin")),
      workspaceBlob,
    );
    assert.strictEqual(
      await fs.readFile(path.join(repo.rootPath, "selected.txt"), "utf8"),
      "selected base\n",
    );
    assert.strictEqual(
      await repo.git("show", "refs/stash:selected.txt"),
      "selected shelf\n",
    );
  });

  it("keeps the existing selective shelf method while delegating its safety boundary", async () => {
    const repo = await createRepo();
    await commitFiles(repo, {
      "selected.txt": "selected base\n",
      "unrelated.txt": "unrelated base\n",
    });
    await repo.writeFile("selected.txt", "selected shelf\n");
    await repo.writeFile("unrelated.txt", "unrelated staged\n");
    await repo.git("add", "--", "unrelated.txt");
    const stagedEntry = await repo.executor.buffer([
      "ls-files",
      "--stage",
      "-z",
      "--",
      "unrelated.txt",
    ]);
    await repo.writeFile("unrelated.txt", "unrelated workspace\n");
    const gitDir = path.join(repo.rootPath, ".git");
    const gitService = new GitService({
      workTreeRoot: repo.rootPath,
      gitDir,
      commonDir: gitDir,
    });

    await gitService.shelveChanges("selected", ["selected.txt"]);

    assert.deepStrictEqual(
      await repo.executor.buffer([
        "ls-files",
        "--stage",
        "-z",
        "--",
        "unrelated.txt",
      ]),
      stagedEntry,
    );
    assert.strictEqual(
      await repo.git("show", ":unrelated.txt"),
      "unrelated staged\n",
    );
    assert.strictEqual(
      await fs.readFile(path.join(repo.rootPath, "unrelated.txt"), "utf8"),
      "unrelated workspace\n",
    );
  });

  it("restores the original index and workspace when the native command fails", async () => {
    const repo = await createRepo();
    await commitFiles(repo, {
      "selected.txt": "selected base\n",
      "unrelated.txt": "unrelated base\n",
    });
    await repo.writeFile("selected.txt", "selected shelf\n");
    await repo.writeFile("unrelated.txt", "unrelated staged\n");
    await repo.git("add", "--", "unrelated.txt");
    const indexBefore = await rawIndex(repo);
    const selectedBefore = await fs.readFile(
      path.join(repo.rootPath, "selected.txt"),
    );
    const unrelatedBefore = await fs.readFile(
      path.join(repo.rootPath, "unrelated.txt"),
    );

    class FailingStashExecutor extends GitExecutor {
      override buffer(
        args: readonly string[],
        options?: GitRunOptions,
      ): Promise<Buffer> {
        if (args[0] === "stash" && args[1] === "push") {
          return Promise.reject(new Error("injected stash failure"));
        }
        return super.buffer(args, options);
      }
    }
    const result = await service(
      repo,
      new FailingStashExecutor(repo.rootPath),
    ).create({
      message: "selected",
      selections: [selectedWorkspace("selected.txt")],
    });

    assert.strictEqual(result.ok, false);
    if (result.ok) assert.fail("expected a typed failure");
    assert.ok(result.recovery);
    assert.deepStrictEqual(await rawIndex(repo), indexBefore);
    assert.deepStrictEqual(
      await fs.readFile(path.join(repo.rootPath, "selected.txt")),
      selectedBefore,
    );
    assert.deepStrictEqual(
      await fs.readFile(path.join(repo.rootPath, "unrelated.txt")),
      unrelatedBefore,
    );
    await assert.rejects(repo.git("rev-parse", "--verify", "refs/stash"));
  });

  it("does not report success when the stash reference does not change", async () => {
    const repo = await createRepo();
    await commitFiles(repo, { "selected.txt": "selected base\n" });
    await repo.writeFile("selected.txt", "selected shelf\n");
    const indexBefore = await rawIndex(repo);
    const workspaceBefore = await fs.readFile(
      path.join(repo.rootPath, "selected.txt"),
    );

    class NoOpStashExecutor extends GitExecutor {
      override buffer(
        args: readonly string[],
        options?: GitRunOptions,
      ): Promise<Buffer> {
        if (args[0] === "stash" && args[1] === "push") {
          return Promise.resolve(Buffer.alloc(0));
        }
        return super.buffer(args, options);
      }
    }
    const result = await service(
      repo,
      new NoOpStashExecutor(repo.rootPath),
    ).create({
      message: "selected",
      selections: [selectedWorkspace("selected.txt")],
    });

    assert.strictEqual(result.ok, false);
    if (result.ok) assert.fail("expected a typed failure");
    assert.ok(result.recovery);
    assert.deepStrictEqual(await rawIndex(repo), indexBefore);
    assert.deepStrictEqual(
      await fs.readFile(path.join(repo.rootPath, "selected.txt")),
      workspaceBefore,
    );
  });

  it("reports an unknown changed state when reference verification fails after stash creation", async () => {
    const repo = await createRepo();
    await commitFiles(repo, { "selected.txt": "selected base\n" });
    await repo.writeFile("selected.txt", "selected shelf\n");
    const indexBefore = await rawIndex(repo);

    class FailingPostStashRefExecutor extends GitExecutor {
      private refReads = 0;

      override buffer(
        args: readonly string[],
        options?: GitRunOptions,
      ): Promise<Buffer> {
        if (
          args[0] === "rev-parse" &&
          args[1] === "--verify" &&
          args[2] === "refs/stash"
        ) {
          this.refReads++;
          if (this.refReads === 2) {
            return Promise.reject(
              new Error("injected reference verification failure"),
            );
          }
        }
        return super.buffer(args, options);
      }
    }
    const result = await service(
      repo,
      new FailingPostStashRefExecutor(repo.rootPath),
    ).create({
      message: "selected",
      selections: [selectedWorkspace("selected.txt")],
    });

    assert.strictEqual(result.ok, false);
    if (result.ok) assert.fail("expected a typed failure");
    assert.match(result.message, /state may have changed/i);
    assert.match(result.recovery ?? "", /git stash list/);
    assert.deepStrictEqual(await rawIndex(repo), indexBefore);
    assert.strictEqual(
      await fs.readFile(path.join(repo.rootPath, "selected.txt"), "utf8"),
      "selected base\n",
    );
    assert.ok((await repo.git("rev-parse", "--verify", "refs/stash")).trim());
  });
});
