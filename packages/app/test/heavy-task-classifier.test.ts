import { describe, expect, it, vi } from "vitest";
import { classifyHeavyCommand } from "../src/heavy-task-classifier.ts";

describe("classifyHeavyCommand", () => {
  it("classifies builtin JS/TS build, test, typecheck, and lint commands as heavy", () => {
    const heavyCommands = [
      "bun test",
      "bun run test",
      "bun run check",
      "bun run build",
      "bun run typecheck",
      "bun run lint",
      "bun check",
      "bun build ./src/index.ts",
      "bun --filter @mira/app run typecheck",
      "npm test",
      "npm t",
      "npm run build",
      "npm run check",
      "npm run type-check",
      "npm run lint",
      "pnpm test",
      "pnpm run build",
      "pnpm --filter web check",
      "pnpm -r typecheck",
      "yarn test",
      "yarn build",
      "yarn run lint",
      "yarn workspace app test:unit",
      "vitest",
      "vitest packages/app/test/bash-tool.test.ts",
      "bunx vitest",
      "bunx vitest foo.test.ts",
      "vitest run",
      "vitest run packages/app/test/bash-tool.test.ts",
      "vitest --run",
      "vitest --watch=false",
      "vitest --no-watch",
      "vitest typecheck",
      "jest",
      "jest --maxWorkers=2",
      "jest --watch=false",
      "jest --no-watch",
      "bun test --watch=false",
      "bun test --no-watch",
      "npm run test -- --watch=false",
      "pnpm test --no-watch",
      "tsc",
      "tsc --noEmit",
      "tsc --watch=false",
      "tsc --no-watch",
      "vue-tsc --noEmit",
      "playwright test",
      "tauri build",
      "bun run tauri build",
      "pnpm tauri build",
    ];
    for (const cmd of heavyCommands) {
      expect(classifyHeavyCommand(cmd), `expected heavy: ${cmd}`).toBe(true);
    }
  });

  it("classifies Rust, Go, JVM, Apple/Swift, Make, and Python heavy commands", () => {
    const heavyCommands = [
      "cargo build",
      "cargo build --release",
      "cargo test",
      "cargo check",
      "cargo clippy --all-targets",
      "cargo +nightly check",
      "cargo tauri build",
      "go build ./...",
      "go test -v ./...",
      "go vet ./...",
      "mvn test",
      "mvn clean package -DskipTests",
      "./mvnw verify",
      "gradle build",
      "./gradlew test",
      "scripts/mvn-slot test -pl server-mall",
      "/Users/dev/repo/scripts/mvn-slot compile",
      "./scripts/gradle-slot check",
      "xcodebuild -scheme Mira build",
      "xcodebuild test -workspace App.xcworkspace",
      "swift build",
      "swift test",
      "make",
      "make -j8 test",
      "make all",
      "pytest",
      "pytest -v tests/",
      "python3 -m pytest tests/",
      "uv run pytest",
      "poetry run pytest",
    ];
    for (const cmd of heavyCommands) {
      expect(classifyHeavyCommand(cmd), `expected heavy: ${cmd}`).toBe(true);
    }
  });

  it("unwraps env assignments, rtk, nice, timeout, bunx, npx, and exec wrappers", () => {
    const wrappedHeavy = [
      "NODE_ENV=test CI=1 bun test",
      "rtk bun test",
      "rtk cargo clippy",
      "nice -n 10 make -j4",
      "timeout 120 bunx vitest run",
      "FOO=1 rtk nice -n 5 timeout -k 5 60 npx -y tsc --noEmit",
      "env -u DEBUG RUST_LOG=info cargo test",
      "pnpm --filter @mira/app exec vitest run",
      "yarn dlx playwright test",
      "bun x tsc --noEmit",
      "bash -c 'cd packages/app && bun test'",
    ];
    for (const cmd of wrappedHeavy) {
      expect(classifyHeavyCommand(cmd), `expected heavy through wrapper: ${cmd}`).toBe(true);
    }
  });

  it("treats watch/serve forms, help/version queries, text mentions, and ordinary commands as non-heavy", () => {
    const nonHeavy = [
      // watch & serve
      "bun test --watch",
      "bun run dev",
      "npm start",
      "pnpm serve",
      "yarn dev",
      "npm run test:watch",
      "pnpm run build:watch",
      "tsc -w",
      "tsc --watch",
      "vitest watch",
      "vitest dev",
      "vitest -w",
      "vitest --watch",
      "vitest --watch=true",
      "jest --watch",
      "jest --watchAll",
      "bun run tauri dev",
      "cargo watch -x test",
      "./gradlew build --continuous",
      "make dev",
      // help & version
      "bun test --help",
      "cargo build --help",
      "cargo --version",
      "tsc --version",
      "tsc -v",
      "go version",
      "mvn -v",
      "mvn --version",
      "./gradlew --version",
      "xcodebuild -version",
      "xcodebuild -list",
      "swift --version",
      "pytest --help",
      "pytest --version",
      "make --version",
      // mentioning heavy commands as text
      'echo "bun test"',
      'printf "cargo build && mvn test"',
      'grep "bun test" package.json',
      'rg "vitest run" packages/',
      'git commit -m "fix bun test and cargo clippy"',
      "bash -c 'echo \"bun test\"'",
      // ordinary / unrecognised commands
      "ls -la",
      "git status",
      "git diff HEAD",
      "cat README.md",
      "node -e 'console.log(1)'",
      "bun -e 'console.log(1)'",
      "./scripts/custom-unknown-helper.sh",
    ];
    for (const cmd of nonHeavy) {
      expect(classifyHeavyCommand(cmd), `expected NOT heavy: ${cmd}`).toBe(false);
    }
  });

  it("supports custom patterns, exclude precedence over patterns and builtins, and ignores invalid regexes with a warning", () => {
    expect(
      classifyHeavyCommand("./scripts/my-custom-compiler --all", {
        patterns: ["my-custom-compiler"],
      }),
    ).toBe(true);

    // Exclude wins over builtins
    expect(
      classifyHeavyCommand("cd packages/app && bun test", {
        exclude: ["^bun test$"],
      }),
    ).toBe(false);

    // Exclude wins over user patterns
    expect(
      classifyHeavyCommand("./scripts/my-custom-compiler --fast", {
        patterns: ["my-custom-compiler"],
        exclude: ["--fast"],
      }),
    ).toBe(false);

    // Multi-segment: excluding one segment still classifies another heavy segment
    expect(
      classifyHeavyCommand("bun test && cargo build", {
        exclude: ["^bun test$"],
      }),
    ).toBe(true);

    // Invalid regex is ignored and triggers warning callback without throwing
    const onInvalid = vi.fn();
    expect(
      classifyHeavyCommand("echo ok", {
        patterns: ["[unclosed-regex"],
        exclude: ["(also-bad"],
        onInvalidPattern: onInvalid,
      }),
    ).toBe(false);
    expect(onInvalid).toHaveBeenCalledTimes(2);
  });
});
