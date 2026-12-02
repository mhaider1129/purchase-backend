"use strict";
// Caller must hold the shared administration lock and the target user row lock.
module.exports = async function protectAccessOwner(db, userId) {
  const present = (
    await db.query(
      "SELECT to_regclass('wici_access.owners') IS NOT NULL AS present",
    )
  ).rows[0]?.present;
  if (
    present &&
    (
      await db.query("SELECT 1 FROM wici_access.owners WHERE user_id=$1", [
        userId,
      ])
    ).rows.length
  )
    throw Object.assign(
      new Error(
        "Owner identity is protected. Review owner succession through the privileged manual process before changing this account.",
      ),
      { statusCode: 403, code: "OWNER_IDENTITY_PROTECTED" },
    );
};
