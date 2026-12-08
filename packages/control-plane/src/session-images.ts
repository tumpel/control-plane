import { sql } from "drizzle-orm";
import { durableDb } from "./db/client.ts";

export const LAST_VISIBLE_TURN = `SELECT v.turn_id FROM turns AS v WHERE v.session_id = s.session_id
  AND v.turn_id NOT IN (SELECT turn_id FROM turn_folds) ORDER BY v.created_at DESC, v.turn_id DESC LIMIT 1`;

export const sessionImageDigests = (storage: Parameters<typeof durableDb>[0]): string[] => {
  const rows = durableDb(storage, {}).all<{ image: string; layer: string | null }>(sql`
    SELECT DISTINCT COALESCE(f.guest_image_digest, l.base_image_digest) AS image,
      l.harness_layer_digest AS layer
    FROM sessions AS s
    JOIN turns AS t ON t.turn_id = (${sql.raw(LAST_VISIBLE_TURN)})
    LEFT JOIN turn_full_images AS f ON f.turn_id = t.turn_id
    LEFT JOIN turn_layered_images AS l ON l.turn_id = t.turn_id
    WHERE s.state != 'Archived' AND (f.turn_id IS NOT NULL OR l.turn_id IS NOT NULL)
  `);
  return [...new Set(rows.flatMap(({ image, layer }) => (layer === null ? [image] : [image, layer])))];
};
