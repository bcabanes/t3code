import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

// The agent never answers. Once the first request reaches its stdin, it exits, its stdout
// breaks, or it hangs.
const makeSilentAgent = Effect.fn(function* (onRequest: "exit" | "break-stdout" | "hang") {
  const requestWritten = yield* Deferred.make<void>();
  const exited = onRequest === "exit" ? Deferred.await(requestWritten) : Effect.never;
  const spawner = ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: exited.pipe(Effect.as(ChildProcessSpawner.ExitCode(134))),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(134) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach(() => Deferred.succeed(requestWritten, undefined)),
        stdout:
          onRequest === "break-stdout"
            ? Stream.fromEffect(Deferred.await(requestWritten)).pipe(
                Stream.flatMap(() => Stream.die("stdout read failed")),
              )
            : Stream.fromEffect(exited).pipe(Stream.drain),
        stderr: Stream.encodeText(Stream.make("page-size.cc:19] Check failed\n")),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );
  const runtime = yield* AcpSessionRuntime.make({
    spawn: { command: "agent", args: [] },
    cwd: process.cwd(),
    clientInfo: { name: "test", version: "0.0.0" },
    linuxCgroupController: null,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size)),
    ),
  );
  return { runtime, requestWritten };
});

describe("AcpSessionRuntime", () => {
  it.effect("fails a pending initialize with the process exit when the agent exits", () =>
    Effect.gen(function* () {
      const { runtime } = yield* makeSilentAgent("exit");
      const error = yield* runtime.initialize().pipe(Effect.flip);
      assert.instanceOf(error, EffectAcpErrors.AcpProcessExitedError);
      assert.strictEqual(error.code, 134);
      assert.include(error.stderr, "page-size.cc");
    }),
  );

  it.effect("fails a pending initialize with the connection error when stdout breaks", () =>
    Effect.gen(function* () {
      const { runtime } = yield* makeSilentAgent("break-stdout");
      const error = yield* runtime.initialize().pipe(Effect.flip);
      assert.instanceOf(error, EffectAcpErrors.AcpTransportError);
    }),
  );

  it.effect("ends a pending initialize as an interrupt when its caller is interrupted", () =>
    Effect.gen(function* () {
      const { runtime, requestWritten } = yield* makeSilentAgent("hang");
      const fiber = yield* runtime.initialize().pipe(Effect.forkChild);
      yield* Deferred.await(requestWritten);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    }),
  );
});
