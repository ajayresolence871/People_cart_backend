
import express from 'express';
import {
  registerUser,
  loginUser,
  getCurrentUser,
} from './auth.controller.js';
import {
  authenticateUser,
  authorizeRoles,
} from '../../middleware/auth.middleware.js';

const router = express.Router();

router.post('/register', registerUser);
router.post('/login', loginUser);

router.get('/me', authenticateUser, authorizeRoles('CUSTOMER', 'ADMIN', 'DELIVERY_PARTNER'), getCurrentUser);

router.get('/admin/health', authenticateUser, authorizeRoles('ADMIN'), (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Admin access confirmed',
    user: {
      id: req.user.id,
      role: req.user.role,
    },
  });
});

export default router;
