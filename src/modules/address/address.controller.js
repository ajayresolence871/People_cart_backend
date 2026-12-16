import { randomUUID } from 'node:crypto';
import prisma from '../../config/database.js';

const FIELD_LIMITS = {
  tag: 32,
  houseNo: 255,
  area: 255,
  landmark: 255,
  recipientName: 100,
  phoneNumber: 32,
};
const EDITABLE_FIELDS = new Set(Object.keys(FIELD_LIMITS));
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseAddress(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Address details must be a JSON object.' };
  }

  if (Object.keys(body).some((field) => !EDITABLE_FIELDS.has(field))) {
    return { error: 'Only editable address fields may be provided.' };
  }

  const fields = {};
  for (const [field, maxLength] of Object.entries(FIELD_LIMITS)) {
    const value = body[field];
    if (field === 'landmark' && value === undefined) {
      fields[field] = '';
      continue;
    }

    if (typeof value !== 'string') {
      return { error: `${field} must be a string.` };
    }

    const trimmed = value.trim();
    if (field !== 'landmark' && trimmed.length === 0) {
      return { error: `${field} is required.` };
    }
    if (trimmed.length > maxLength) {
      return {
        error: `${field} must be ${maxLength} characters or fewer.`,
      };
    }
    fields[field] = trimmed;
  }

  return { fields };
}

function authenticatedCustomerId(req) {
  const userId = req.user?.id;
  return typeof userId === 'string' && UUID_PATTERN.test(userId)
    ? userId
    : null;
}

function addressIdFromRequest(req) {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
}

function serializeAddress(address) {
  return {
    id: address.id,
    tag: address.tag,
    house_no: address.houseNo,
    area: address.area,
    landmark: address.landmark,
    recipient_name: address.recipientName,
    phone_number: address.phoneNumber,
    is_default: address.isDefault,
    created_at: address.createdAt.toISOString(),
  };
}

function logDatabaseError(action, error) {
  console.error(`Address ${action} failed.`, {
    name: error?.name ?? 'UnknownError',
    code: error?.code,
  });
}

export function createAddressController(database = prisma) {
  async function listAddresses(req, res) {
    const userId = authenticatedCustomerId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated user.',
      });
    }

    try {
      const addresses = await database.customerAddress.findMany({
        where: { userId },
        orderBy: { createdAt: 'asc' },
      });

      return res.status(200).json({
        success: true,
        data: addresses.map(serializeAddress),
      });
    } catch (error) {
      logDatabaseError('list', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to fetch addresses.',
      });
    }
  }

  async function createAddress(req, res) {
    const userId = authenticatedCustomerId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated user.',
      });
    }

    const parsed = parseAddress(req.body);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }

    try {
      const address = await database.customerAddress.create({
        data: {
          id: randomUUID(),
          userId,
          ...parsed.fields,
          isDefault: false,
        },
      });

      return res.status(201).json({
        success: true,
        data: serializeAddress(address),
      });
    } catch (error) {
      if (error?.code === 'P2002') {
        return res.status(409).json({
          success: false,
          message: 'Unable to create the address.',
        });
      }
      logDatabaseError('create', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to create the address.',
      });
    }
  }

  async function updateAddress(req, res) {
    const userId = authenticatedCustomerId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated user.',
      });
    }

    const id = addressIdFromRequest(req);
    if (!id) {
      return res.status(400).json({
        success: false,
        message: 'Address ID is invalid.',
      });
    }

    const parsed = parseAddress(req.body);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }

    try {
      const address = await database.customerAddress.update({
        where: { userId_id: { userId, id } },
        data: parsed.fields,
      });

      return res.status(200).json({
        success: true,
        data: serializeAddress(address),
      });
    } catch (error) {
      if (error?.code === 'P2025') {
        return res.status(404).json({
          success: false,
          message: 'Address not found.',
        });
      }
      logDatabaseError('update', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to update the address.',
      });
    }
  }

  async function deleteAddress(req, res) {
    const userId = authenticatedCustomerId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated user.',
      });
    }

    const id = addressIdFromRequest(req);
    if (!id) {
      return res.status(400).json({
        success: false,
        message: 'Address ID is invalid.',
      });
    }

    try {
      const address = await database.customerAddress.delete({
        where: { userId_id: { userId, id } },
      });

      return res.status(200).json({
        success: true,
        data: serializeAddress(address),
      });
    } catch (error) {
      if (error?.code === 'P2025') {
        return res.status(404).json({
          success: false,
          message: 'Address not found.',
        });
      }
      logDatabaseError('delete', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to delete the address.',
      });
    }
  }

  return { listAddresses, createAddress, updateAddress, deleteAddress };
}
