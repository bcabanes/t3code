// @effect-diagnostics nodeBuiltinImport:off - Nx calls createNodes synchronously while it builds the project graph.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { CreateNodes, TargetConfiguration } from "nx/src/devkit-exports";
import { getGlobPatternsFromPackageManagerWorkspaces } from "nx/src/plugins/package-json";

// Splits `test` into one task per file (`split`) or per folder (`splitByFolder`, for suites whose
// files cost seconds each to start), like the Atomizer. @nx/vitest can't: tests run through
// Vite+ with no standalone vitest. CI runs `test-ci`; locally `test` stays one run.
export interface SplitTestsOptions {
  readonly ciTargetName: string;
  readonly split: ReadonlyArray<string>;
  readonly splitByFolder?: ReadonlyArray<string>;
  readonly exclude?: ReadonlyArray<string>;
}

const TEST_FILE_GLOB = "**/*.{test,spec}.{ts,tsx,mts,mjs,js}";
const SKIPPED_DIRECTORY = /(^|\/)(node_modules|dist|dist-exe|dist-electron|\.t3)$/;
const BROWSER_TEST_FILE = /\.browser\.test\.tsx?$/;

// Two folder levels, e.g. src/components/chat, keep groups near a minute on CI.
const folderGroup = (file: string) => {
  const folder = NodePath.dirname(file).split("/").slice(0, 3).join("/");
  return BROWSER_TEST_FILE.test(file) ? `${folder}.browser` : folder;
};

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);

const quoteShellArg = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const splitTargets = ({
  options,
  projectDirectory,
  groupOf,
}: {
  readonly options: SplitTestsOptions;
  readonly projectDirectory: string;
  readonly groupOf: (file: string) => string;
}): Record<string, TargetConfiguration> => {
  const excluded = new Set(options.exclude);
  const testFiles = NodeFS.globSync(TEST_FILE_GLOB, {
    cwd: projectDirectory,
    exclude: (path) => SKIPPED_DIRECTORY.test(path),
  })
    .filter((file) => !excluded.has(file))
    .toSorted();
  const groups = Map.groupBy(testFiles, groupOf);
  const groupTargets = [...groups].map(([group, files]) => [
    `${options.ciTargetName}--${group}`,
    {
      command: `vp test run ${files.map(quoteShellArg).join(" ")}`,
      options: { cwd: "{projectRoot}" },
      cache: true,
    } satisfies TargetConfiguration,
  ]);
  return {
    ...Object.fromEntries(groupTargets),
    [options.ciTargetName]: {
      executor: "nx:noop",
      dependsOn: groupTargets.map(([name]) => name),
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
      const projectDirectory = NodePath.join(context.workspaceRoot, root);
      const targets = options.split.includes(root)
        ? splitTargets({ options, projectDirectory, groupOf: (file) => file })
        : options.splitByFolder?.includes(root)
          ? splitTargets({ options, projectDirectory, groupOf: folderGroup })
          : { [options.ciTargetName]: { executor: "nx:noop", dependsOn: ["test"] } };
      return [[manifestFile, { projects: { [root]: { targets } } }]] as const;
    });
  },
];
