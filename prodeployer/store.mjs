/**
 * The deployer's two queries. It reads every row, and writes back only what
 * it did -- never `desired`, `desired_spec` or `generation`, which are the
 * admin's (through proserver/).
 *
 * The status is written only if the row's generation is still the one this
 * pass acted on: an admin who asked for something else mid-deploy keeps the
 * row `pending` for the next pass. What is actually running is written
 * either way, because it is true either way.
 */

export function createStore(pool) {
  return {
    async rows() {
      const { rows } = await pool.query(
        `SELECT app_id, slug, host_port, desired, desired_spec, current_spec, previous_spec,
                status, generation, attempted, gateway_secret
           FROM app_backends ORDER BY app_id`,
      )
      return rows
    },

    async record(row, { status, detail, current, previous }) {
      await pool.query(
        `UPDATE app_backends
            SET current_spec  = CASE WHEN $2::boolean THEN $3::jsonb ELSE current_spec END,
                previous_spec = CASE WHEN $2::boolean THEN $4::jsonb ELSE previous_spec END,
                status        = CASE WHEN generation = $5 THEN $6 ELSE status END,
                status_detail = CASE WHEN generation = $5 THEN $7 ELSE status_detail END,
                attempted     = GREATEST(attempted, $5),
                updated_at    = now()
          WHERE app_id = $1`,
        [
          row.app_id,
          current !== undefined,
          current === undefined ? null : JSON.stringify(current),
          previous === undefined || previous === null ? null : JSON.stringify(previous),
          row.generation,
          status,
          detail ?? null,
        ],
      )
    },
  }
}
