import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./index";
import { type CopyLane, copyTranscripts, type OldTurn } from "./old-transcripts.ts";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: { TurnCopier: typeof TurnCopier };
    }
  }
}

export class TurnCopier extends WorkerEntrypoint<Env> implements CopyLane {
  copy(turns: OldTurn[], attempt: number): Promise<void> {
    return copyTranscripts(this.env, turns, attempt);
  }
}
