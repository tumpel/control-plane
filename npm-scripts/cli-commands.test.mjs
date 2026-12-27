import assert from "node:assert/strict";
import { test } from "node:test";
import { cliCommands } from "./cli-commands.mjs";

test("a command counts with an attribute before its enum and with its arguments in a struct", () => {
  const source = `
#[derive(Subcommand)]
#[expect(
    clippy::large_enum_variant,
    reason = "the parsed command is never copied"
)]
enum Command {
    /// Show who is signed in.
    Whoami,
    Session {
        #[command(subcommand)]
        command: SessionCommand,
    },
}

#[derive(Subcommand)]
enum SessionCommand {
    Start(SessionStartArgs),
    #[command(group(ArgGroup::new("change").required(true).args(["add", "remove"])))]
    PatchTags {
        session_id: String,
    },
}
`;
  assert.deepEqual(
    [...cliCommands(source, "main.rs")],
    ["tumpel whoami", "tumpel session", "tumpel session start", "tumpel session patch-tags"],
  );
});

test("a source whose commands cannot be read is refused", () => {
  assert.throws(
    () => cliCommands("fn main() {}", "main.rs"),
    /found no command of "tumpel" in enum Command of main\.rs/,
  );
  const unreadableSession = `
#[derive(Subcommand)]
enum Command {
    Session {
        command: SessionCommand,
    },
}
`;
  assert.throws(
    () => cliCommands(unreadableSession, "main.rs"),
    /found no command of "tumpel session" in enum SessionCommand of main\.rs/,
  );
});
