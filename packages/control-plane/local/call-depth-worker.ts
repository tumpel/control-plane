import { HostChannel as LiveHostChannel, Tenant as LiveTenant } from "../src/index.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

const CALL_DEPTH_LIMIT = 16;
const PREPARE_MS = 20;
const DEPTH_REACHED = "Subrequest depth limit exceeded.";

type Failure = "Reset" | "Depth" | "Read" | "HostLost";

type Request = { callDepth: number };
type Stub = Record<string, (...input: unknown[]) => Promise<unknown>>;

const isRequest = (value: unknown): value is Request =>
  typeof value === "object" && value !== null && "callDepth" in value;

class OpenRequests {
  private readonly open: Request[] = [];

  async run<Input extends unknown[], Output>(
    input: Input,
    handle: (...input: Input) => Output | Promise<Output>,
  ): Promise<Output> {
    const last = input.at(-1);
    const request = isRequest(last) ? last : { callDepth: 0 };
    this.open.push(request);
    try {
      return await handle(...((isRequest(last) ? input.slice(0, -1) : input) as Input));
    } finally {
      this.open.splice(this.open.indexOf(request), 1);
    }
  }

  callsTo<Namespace extends object>(namespace: Namespace): Namespace {
    const counted = (stub: Stub): Stub =>
      new Proxy(stub, {
        get:
          (_, method) =>
          async (...input: unknown[]) =>
            stub[String(method)]?.(...input, this.next()),
      });
    return new Proxy(namespace, {
      get: (target, name) => {
        const own = Reflect.get<object, string | symbol>(target, name).bind(target);
        return name === "get" || name === "getByName" ? (id: unknown) => counted(own(id)) : own;
      },
    });
  }

  private next(): Request {
    const callDepth = (this.open.at(-1)?.callDepth ?? 0) + 1;
    if (callDepth > CALL_DEPTH_LIMIT) throw new Error(DEPTH_REACHED);
    return { callDepth };
  }
}

export class HostChannel extends LiveHostChannel {
  private readonly requests = new OpenRequests();

  constructor(...[ctx, env]: ConstructorParameters<typeof LiveHostChannel>) {
    super(ctx, env);
    this.env = { ...env, TENANT: this.requests.callsTo(env.TENANT) };
  }

  override webSocketMessage(...input: Parameters<LiveHostChannel["webSocketMessage"]>): Promise<void> {
    return this.requests.run(input, (...own) => super.webSocketMessage(...own));
  }

  drop(): void {
    for (const socket of this.ctx.getWebSockets()) socket.close(1001, "the host lost its connection");
  }

  override send(...input: Parameters<LiveHostChannel["send"]>): ReturnType<LiveHostChannel["send"]> {
    return this.requests.run(input, (...own) => super.send(...own));
  }

  override welcome(...input: Parameters<LiveHostChannel["welcome"]>): Promise<void> {
    return this.requests.run(input, (...own) => super.welcome(...own));
  }
}

export class Tenant extends LiveTenant {
  private readonly requests = new OpenRequests();

  constructor(...[ctx, env]: ConstructorParameters<typeof LiveTenant>) {
    super(ctx, env);
    this.env = { ...env, HOST: this.requests.callsTo(env.HOST) };
  }

  private failure: Failure | null = null;

  failNext(failure: Failure): void {
    this.failure = failure;
    const { env } = this;
    if (failure !== "Read") return;
    const get = async (): Promise<never> => {
      this.env = env;
      throw new Error("get: The request exceeded the maximum Workers subrequest depth. (10034)");
    };
    const STORE = new Proxy(env.STORE, {
      get: (store, name) => (name === "get" ? get : Reflect.get(store, name).bind(store)),
    });
    this.env = { ...env, STORE };
  }

  override handle(...input: Parameters<LiveTenant["handle"]>): ReturnType<LiveTenant["handle"]> {
    return this.requests.run(input, (...own) => {
      const { failure } = this;
      const breaks = failure === "Reset" || failure === "Depth";
      if (!breaks || !JSON.stringify(own).includes('"TurnLines"')) return super.handle(...own);
      this.failure = null;
      if (failure === "Reset") this.ctx.abort("Tenant API reset onto the deployed code");
      throw new Error(DEPTH_REACHED);
    });
  }

  protected override async preparePending(
    ...input: Parameters<LiveTenant["preparePending"]>
  ): ReturnType<LiveTenant["preparePending"]> {
    await scheduler.wait(PREPARE_MS);
    if (this.failure !== "HostLost") return super.preparePending(...input);
    this.failure = null;
    const host = this.host(input[2]) as unknown as HostChannel;
    await host.drop();
    while (await host.raiseWake()) await scheduler.wait(PREPARE_MS);
    return { kind: "Failed", reason: "CredentialExpired", detail: "the credential expired" };
  }
}
