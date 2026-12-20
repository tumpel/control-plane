import { v4 } from "uuid";

export const newId = (): string => crypto.randomUUID();

export const seededId = (random: Uint8Array): string => v4({ random });
