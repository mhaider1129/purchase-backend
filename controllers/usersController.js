// controllers/usersController.js
const pool = require('../config/db');
const withTransaction = require('../utils/withTransaction');
const protectAccessOwner = require('../utils/protectAccessOwner');
const { getPermissionsForUserId } = require('../utils/permissionService');
const createHttpError = require('../utils/httpError');
const ensureRequesterSectionAssignments = require('../utils/ensureRequesterSectionAssignments');

const ensureInstituteMatch = async (client, instituteId, { departmentId, warehouseId }) => {
  if (!Number.isInteger(instituteId)) {
    return;
  }

  if (Number.isInteger(departmentId)) {
    const { rows } = await client.query(
      'SELECT institute_id FROM departments WHERE id = $1',
      [departmentId]
    );
    const departmentInstituteId = rows[0]?.institute_id;
    if (!Number.isInteger(departmentInstituteId)) {
      throw createHttpError(400, 'Department not found');
    }
    if (departmentInstituteId !== instituteId) {
      throw createHttpError(403, 'Department is outside your institute');
    }
  }

  if (Number.isInteger(warehouseId)) {
    const { rows } = await client.query(
      'SELECT institute_id FROM warehouses WHERE id = $1',
      [warehouseId]
    );
    const warehouseInstituteId = rows[0]?.institute_id;
    if (!Number.isInteger(warehouseInstituteId)) {
      throw createHttpError(400, 'Warehouse not found');
    }
    if (warehouseInstituteId !== instituteId) {
      throw createHttpError(403, 'Warehouse is outside your institute');
    }
  }
};

// 🚫 Deactivate user by ID
const deactivateUser = async (req, res, next) => {
  const { id } = req.params;
  const { role, id: actingUserId } = req.user;

  if (!req.user.hasPermission('users.manage')) {
    return next(createHttpError(403, 'You do not have permission to deactivate users'));
  }

  try {
    const message = await withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('permission-administration:v1',0))");
      const actor = (await client.query('SELECT id,institute_id,is_active FROM users WHERE id=$1 FOR SHARE', [actingUserId])).rows[0];
      const user = (await client.query('SELECT id,is_active,name,institute_id FROM users WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!actor?.is_active || !actor.institute_id || !user || user.institute_id !== actor.institute_id)
        throw createHttpError(404, 'User not found');
      if (!(await getPermissionsForUserId(actingUserId, client)).permissions.includes('users.manage')) throw createHttpError(403, 'Current users.manage permission is required');
      await protectAccessOwner(client, id);
      if (Number(id) === Number(actingUserId)) throw createHttpError(403, 'Self deactivation is prohibited');
      if (!user.is_active) return `User ID ${id} is already deactivated`;
      await client.query('UPDATE users SET is_active=false WHERE id=$1', [id]);
      await client.query("INSERT INTO audit_logs(action,actor_id,target_id,description) VALUES('User Deactivated',$1,$2,$3)", [actingUserId,id,`User ${user.name} (ID ${id}) was deactivated`]);
      return `User ID ${id} deactivated successfully`;
    }, { pool });
    res.status(200).json({ success: true, message });
  } catch (err) {
    next(err.statusCode ? err : createHttpError(500, 'Failed to deactivate user'));
  }
};

const assignUser = async (req, res, next) => {
  const { id } = req.params;
  const { role: actingRole } = req.user;
  const { role, role_id, department_id, section_id, section_ids, warehouse_id, can_request_medication } = req.body;

  if (!req.user.hasPermission('users.manage')) {
    return next(createHttpError(403, 'You do not have permission to manage users'));
  }

  const userId = parseInt(id, 10);
  if (Number.isNaN(userId)) {
    return next(createHttpError(400, 'Invalid user ID'));
  }

  let departmentId = null;
  if (typeof department_id !== 'undefined' && department_id !== null && department_id !== '') {
    departmentId = parseInt(department_id, 10);
    if (Number.isNaN(departmentId)) {
      return next(createHttpError(400, 'Invalid department ID'));
    }
  }

  let sectionId = null;
  if (typeof section_id !== 'undefined' && section_id !== null && section_id !== '') {
    sectionId = parseInt(section_id, 10);
    if (Number.isNaN(sectionId)) {
      return next(createHttpError(400, 'Invalid section ID'));
    }
  }


  const parseSectionIds = (value) => {
    if (typeof value === 'undefined') return null;
    const rawValues = Array.isArray(value) ? value : [value];
    const parsed = [];
    for (const raw of rawValues) {
      if (raw === null || raw === undefined || raw === '') continue;
      const sectionIdValue = parseInt(raw, 10);
      if (Number.isNaN(sectionIdValue)) {
        return undefined;
      }
      if (!parsed.includes(sectionIdValue)) parsed.push(sectionIdValue);
    }
    return parsed;
  };

  const assignedSectionIds = parseSectionIds(section_ids);
  if (assignedSectionIds === undefined) {
    return next(createHttpError(400, 'Invalid section IDs'));
  }

  let warehouseId = null;
  if (typeof warehouse_id !== 'undefined' && warehouse_id !== null && warehouse_id !== '') {
    warehouseId = parseInt(warehouse_id, 10);
    if (Number.isNaN(warehouseId)) {
      return next(createHttpError(400, 'Invalid warehouse ID'));
    }
  }

  const shouldUpdateMedication = typeof can_request_medication !== 'undefined';
  let parsedMedicationValue = null;
  if (shouldUpdateMedication) {
    if (typeof can_request_medication === 'boolean') {
      parsedMedicationValue = can_request_medication;
    } else if (typeof can_request_medication === 'string') {
      const normalized = can_request_medication.trim().toLowerCase();
      if (normalized === 'true' || normalized === 'false') {
        parsedMedicationValue = normalized === 'true';
      } else {
        return next(createHttpError(400, 'can_request_medication must be a boolean value'));
      }
    } else {
      return next(createHttpError(400, 'can_request_medication must be a boolean value'));
    }
  }

  try {
    await ensureRequesterSectionAssignments();
    await withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('permission-administration:v1',0))");
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId]);
      const currentActor = (await client.query('SELECT id,role,institute_id,is_active FROM users WHERE id=$1 FOR SHARE', [req.user.id])).rows[0];
      if (!currentActor?.is_active || !currentActor.institute_id || currentActor.institute_id !== req.user.institute_id || currentActor.role !== req.user.role
          || !(await getPermissionsForUserId(req.user.id, client)).permissions.includes('users.manage'))
        throw createHttpError(403, 'Current institute user-management authority is required');

      await ensureInstituteMatch(client, req.user?.institute_id, {
        departmentId,
        warehouseId,
      });

      const userRes = await client.query(
        `SELECT id, role, institute_id FROM users WHERE id = $1`,
        [userId]
      );

      if (userRes.rowCount === 0) {
        throw createHttpError(404, 'User not found');
      }

      const existingUser = userRes.rows[0];
      if (existingUser.role === 'admin' && actingRole !== 'admin') {
        throw createHttpError(403, 'Only Admin can modify other Admin accounts');
      }

      if (Number.isInteger(req.user?.institute_id) && existingUser.institute_id !== req.user.institute_id) {
        throw createHttpError(403, 'User is outside your institute');
      }

      await protectAccessOwner(client, userId);

      const roleProvided = typeof role !== 'undefined' || typeof role_id !== 'undefined';
      let targetRoleName = existingUser.role;
      let roleNameFromId = null;

      if (typeof role_id !== 'undefined') {
        const parsedRoleId = parseInt(role_id, 10);
        if (Number.isNaN(parsedRoleId)) {
          throw createHttpError(400, 'Invalid role ID');
        }
        const roleRes = await client.query('SELECT name FROM roles WHERE id = $1', [parsedRoleId]);
        if (roleRes.rowCount === 0) {
          throw createHttpError(400, 'Invalid role specified');
        }
        roleNameFromId = roleRes.rows[0].name;
        targetRoleName = roleNameFromId;
      }

      if (typeof role !== 'undefined') {
        const normalizedRole = String(role).trim();
        if (!normalizedRole) {
          throw createHttpError(400, 'Role cannot be empty');
        }
        if (roleNameFromId && roleNameFromId.trim().toLowerCase() !== normalizedRole.toLowerCase()) {
          throw createHttpError(400, 'Provided role does not match the supplied role ID');
        }
        if (!roleNameFromId) {
          const roleRes = await client.query(
            'SELECT name FROM roles WHERE LOWER(TRIM(name)) = LOWER($1) LIMIT 1',
            [normalizedRole]
          );
          if (roleRes.rowCount === 0) {
            throw createHttpError(400, 'Invalid role specified');
          }
          targetRoleName = roleRes.rows[0].name;
        } else {
          targetRoleName = roleNameFromId;
        }
      }


      if (roleProvided) {
        const privilegedRoles = ['admin'];
        if (privilegedRoles.includes(targetRoleName) && actingRole !== 'admin') {
          throw createHttpError(403, 'Only Admin can assign privileged roles');
        }
      }

      const sectionsToAssign = assignedSectionIds || (sectionId ? [sectionId] : []);
      if (sectionsToAssign.length > 0) {
        if (!Number.isInteger(departmentId)) {
          throw createHttpError(400, 'Department is required when assigning sections');
        }
        const sectionCheck = await client.query(
          `SELECT id FROM sections WHERE department_id = $1 AND id = ANY($2::int[])`,
          [departmentId, sectionsToAssign],
        );
        if (sectionCheck.rowCount !== sectionsToAssign.length) {
          throw createHttpError(400, 'One or more sections do not belong to the selected department');
        }
      }

      const result = await client.query(
        `UPDATE users
           SET role = $1,
               department_id = $2,
               section_id = $3,
               warehouse_id = $4,
               can_request_medication = COALESCE($5::BOOLEAN, can_request_medication)
         WHERE id = $6 RETURNING id`,
        [
          targetRoleName,
          departmentId,
          sectionId,
          warehouseId,
          shouldUpdateMedication ? parsedMedicationValue : null,
          userId,
        ]
      );

      if (result.rowCount === 0) {
        throw createHttpError(404, 'User not found');
      }

      await client.query('DELETE FROM user_section_assignments WHERE user_id = $1', [userId]);
      if (sectionsToAssign.length > 0) {
        await client.query(
          `INSERT INTO user_section_assignments (user_id, section_id)
           SELECT $1, unnest($2::int[])
           ON CONFLICT DO NOTHING`,
          [userId, sectionsToAssign],
        );
      }

      // Direct grants have independent provenance. Changing the legacy role must
      // not erase/reseed them; inherited grants follow role_permissions at read.

    }, { pool });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Failed to assign user:', err);
    next(err.statusCode ? err : createHttpError(500, 'Failed to assign user'));
  }
};

const getAllByRole = async (role) => {
  try {
    const { rows } = await pool.query('SELECT * FROM users WHERE role = $1', [role]);
    return rows;
  } catch (err) {
    console.error(`❌ Failed to get users by role ${role}:`, err);
    throw new Error(`Failed to get users by role ${role}`);
  }
};

module.exports = { deactivateUser, assignUser, getAllByRole };