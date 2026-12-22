export default {
  writeDataPoint: async (point: unknown, env: { RECORDER_ORIGIN: string }): Promise<void> => {
    await fetch(`${env.RECORDER_ORIGIN}/points`, { method: "POST", body: JSON.stringify(point) });
  },
};
