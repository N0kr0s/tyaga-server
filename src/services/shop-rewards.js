// Caller holds the player's row lock and owns the surrounding transaction.
async function grantPoints(c, playerId, source, amount, type = "other") {
  if (!Number.isSafeInteger(amount) || amount <= 0) return;
  await c.query("UPDATE players SET points=points+$2 WHERE id=$1", [
    playerId,
    amount,
  ]);
  await c.query(
    "INSERT INTO points_transactions(player_id,amount,type) VALUES($1,$2,$3)",
    [playerId, amount, type],
  );
  const events = await c.query(
    "SELECT * FROM global_quests WHERE starts_at<=clock_timestamp() AND ends_at>clock_timestamp() ORDER BY code FOR UPDATE",
  );
  for (const event of events.rows) {
    const added = await c.query(
      "INSERT INTO global_contributions(event_code,source,player_id,amount) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING amount",
      [event.code, source, playerId, amount],
    );
    if (added.rowCount)
      await c.query(
        "UPDATE global_quests SET progress=progress+$2 WHERE code=$1",
        [event.code, amount],
      );
  }
}
// There is deliberately no public "complete quest" endpoint. Only a verified
// gameplay mechanic can call this function. The coffee quest remains disabled.
async function completeQuest(c, playerId, code) {
  const quest = (
    await c.query(
      "SELECT * FROM quests WHERE code=$1 AND available FOR UPDATE",
      [code],
    )
  ).rows[0];
  if (!quest) return false;
  const insert = await c.query(
    "INSERT INTO player_quests(player_id,quest_code) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING quest_code",
    [playerId, code],
  );
  if (!insert.rowCount) return false;
  await grantPoints(
    c,
    playerId,
    "quest:" + code + ":" + playerId,
    quest.reward_points,
  );
  return true;
}
module.exports = { grantPoints, completeQuest };
