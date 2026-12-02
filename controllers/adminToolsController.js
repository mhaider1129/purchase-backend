// controllers/adminToolsController.js
const pool = require('../config/db');
const { successResponse, errorResponse } = require('../utils/responseFormatter');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 🚫 Deactivate a user by email via the Admin Tools page
const deactivateUserByEmail = async (req, res) => {
  const { email } = req.body || {};
  const actingUser = req.user || {};
  const actingUserId = actingUser.id;

  if (!req.user?.hasPermission?.('users.manage')) {
    return errorResponse(res, 403, 'You do not have permission to deactivate users');
  }

  if (typeof email !== 'string' || !EMAIL_REGEX.test(email.trim())) {
    return errorResponse(res, 400, 'A valid email address is required');
  }

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const userRes = await pool.query(
      `SELECT id, name, email, is_active
         FROM users
        WHERE LOWER(email) = $1
        LIMIT 1`,
      [normalizedEmail]
    );

    if (userRes.rowCount === 0) {
      return errorResponse(res, 404, `No user found with email ${normalizedEmail}`);
    }

    // Reuse the scoped, owner-protected, transactional deactivation writer.
    return require('./usersController').deactivateUser(
      { user: req.user, params: { id: String(userRes.rows[0].id) } },
      { status: () => ({ json: (payload) => successResponse(res, payload.message) }) },
      (error) => errorResponse(res, error.statusCode || 500, error.message),
    );
  } catch (err) {
    console.error('❌ Failed to deactivate user by email:', err);
    return errorResponse(res, 500, 'Failed to deactivate user');
  }
};

module.exports = {
  deactivateUserByEmail
};