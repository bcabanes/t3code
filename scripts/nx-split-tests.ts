// @effect-diagnostics nodeBuiltinImport:off - Nx calls createNodes synchronously while it builds the project graph.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { CreateNodes, TargetConfiguration } from "nx/src/devkit-exports";
import { getGlobPatternsFromPackageManagerWorkspaces } from "nx/src/plugins/package-json";

// Splits a project's `test` script into one task per test file, the way the Atomizer does, so
// Nx Cloud workers share a large suite. @nx/vitest can't do it here: tests run through Vite+,
// and the workspace installs no standalone vitest. CI runs `test-ci`; locally `test` stays one run.
export interface SplitTestsOptions {
  readonly ciTargetName: string;
  readonly split: ReadonlyArray<string>;
  readonly exclude?: ReadonlyArray<string>;
}

const TEST_FILE_GLOB = "**/*.{test,spec}.{ts,tsx,mts,mjs,js}";
const SKIPPED_DIRECTORY = /(^|\/)(node_modules|dist|dist-exe|dist-electron|\.t3)$/;

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);

const quoteShellArg = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const splitTargets = ({
  options,
  projectDirectory,
}: {
  readonly options: SplitTestsOptions;
  readonly projectDirectory: string;
}): Record<string, TargetConfiguration> => {
  const excluded = new Set(options.exclude);
  const testFiles = NodeFS.globSync(TEST_FILE_GLOB, {
    cwd: projectDirectory,
    exclude: (path) => SKIPPED_DIRECTORY.test(path),
  })
    .filter((file) => !excluded.has(file))
    .toSorted();
  const fileTargets = testFiles.map((file) => [
    `${options.ciTargetName}--${file}`,
    {
      command: `vp test run ${quoteShellArg(file)}`,
      options: { cwd: "{projectRoot}" },
      cache: true,
    } satisfies TargetConfiguration,
  ]);
  return {
    ...Object.fromEntries(fileTargets),
    [options.ciTargetName]: {
      executor: "nx:noop",
      dependsOn: fileTargets.map(([name]) => name),
      metadata: { nonAtomizedTarget: "test" },
    },
  };
};

export const createNodes: CreateNodes<SplitTestsOptions> = [
  "**/package.json",
  (manifestFiles, options, context) => {
    if (options === undefined) return [];
    const workspacePatterns = getGlobPatternsFromPackageManagerWorkspaces(context.workspaceRoot);
    return manifestFiles.flatMap((manifestFile) => {
      if (!workspacePatterns.some((pattern) => NodePath.matchesGlob(manifestFile, pattern))) {
        return [];
      }
      const manifest = decodeManifest(
        NodeFS.readFileSync(NodePath.join(context.workspaceRoot, manifestFile), "utf8"),
      );
      if (Option.isNone(manifest) || manifest.value.scripts?.test === undefined) return [];
      const root = NodePath.dirname(manifestFile);
      const targets = options.split.includes(root)
        ? splitTargets({ options, projectDirectory: NodePath.join(context.workspaceRoot, root) })
        : { [options.ciTargetName]: { executor: "nx:noop", dependsOn: ["test"] } };
      return [[manifestFile, { projects: { [root]: { targets } } }]] as const;
    });
  },
];
