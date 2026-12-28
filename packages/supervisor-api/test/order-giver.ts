import type { HostOrders } from "../src/host-orders.ts";

interface Env {
  HOST_ORDERS: DurableObjectNamespace<HostOrders>;
}

export default {
  async fetch(request, env): Promise<Response> {
    const { hostId, order, answerBy } = await request.json<{ hostId: string; order: unknown; answerBy: string }>();
    return Response.json(await env.HOST_ORDERS.getByName(hostId).order(hostId, order, answerBy));
  },
} satisfies ExportedHandler<Env>;
