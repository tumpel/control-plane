import { HostChannel as LiveHostChannel, Tenant as LiveTenant } from "../src/index.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

const CALL_DEPTH_LIMIT = 16;
const PREPARE_MS = 20;
const DEPTH_REACHED = "Subrequest depth limit exceeded.";

type LinesFailure = "Reset" | "Depth";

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

  private failure: LinesFailure | null = null;

  failNextLines(failure: LinesFailure): void {
    this.failure = failure;
  }

  override handle(...input: Parameters<LiveTenant["handle"]>): ReturnType<LiveTenant["handle"]> {
    return this.requests.run(input, (...own) => {
      const { failure } = this;
      if (failure === null || !JSON.stringify(own).includes('"TurnLines"')) return super.handle(...own);
      this.failure = null;
      if (failure === "Reset") this.ctx.abort("Tenant API reset onto the deployed code");
      throw new Error(DEPTH_REACHED);
    });
  }

  protected override async prepareOffer(
    ...input: Parameters<LiveTenant["prepareOffer"]>
  ): ReturnType<LiveTenant["prepareOffer"]> {
    await scheduler.wait(PREPARE_MS);
    return super.prepareOffer(...input);
  }
}
