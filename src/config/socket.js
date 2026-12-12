const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const logger = require('../utils/logger');
const { createCorsOptions } = require('./cors');

let io = null;

const setupSocketIO = (server) => {
  const { origin } = createCorsOptions();
  io = new Server(server, {
    cors: {
      origin,
      credentials: true,
      methods: ['GET', 'POST'],
    },
    transports: ['websocket', 'polling'],
    allowEIO3: true,
  });

  // Authentication middleware
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token || socket.handshake.headers.authorization;
      
      if (!token) {
        return next(new Error('Authentication error: Token required'));
      }

      const cleanToken = token.replace('Bearer ', '');
      const decoded = jwt.verify(cleanToken, process.env.JWT_SECRET);
      if (decoded.type && decoded.type !== 'access') {
        return next(new Error('Authentication error: Invalid token type'));
      }
      
      socket.userId = decoded.sub;
      socket.userRole = decoded.role;
      socket.userEmail = decoded.email;
      
      next();
    } catch (error) {
      logger.error('Socket authentication error:', error);
      next(new Error('Authentication error: Invalid token'));
    }
  });

  // Connection handler
  io.on('connection', (socket) => {
    logger.info(`User ${socket.userId} (${socket.userEmail}) connected to Socket.IO`);

    // Join user to their personal room
    socket.join(`user:${socket.userId}`);

    // Join user to role-based rooms
    socket.join(`role:${socket.userRole}`);

    // Handle user joining specific project (only project members/leader/mentor or admin)
    socket.on('project:subscribe', async (projectId) => {
      try {
        const mongoose = require('mongoose');
        if (!mongoose.Types.ObjectId.isValid(projectId)) return;
        const isAdmin = String(socket.userRole || '').toLowerCase() === 'admin';
        if (!isAdmin) {
          const Project = require('../models/Project');
          const allowed = await Project.exists({
            _id: projectId,
            $or: [
              { teamLeaderId: socket.userId },
              { mentorId: socket.userId },
              { 'teamMembers.userId': socket.userId },
            ],
          });
          if (!allowed) return;
        }
        socket.join(`project:${projectId}`);
        logger.info(`User ${socket.userId} subscribed to project ${projectId}`);
      } catch (err) {
        logger.warn('Socket project:subscribe rejected:', err?.message);
      }
    });

    // Handle user leaving specific project
    socket.on('project:unsubscribe', (projectId) => {
      socket.leave(`project:${projectId}`);
      logger.info(`User ${socket.userId} unsubscribed from project ${projectId}`);
    });

    // Handle workshop subscription
    socket.on('workshop:subscribe', (workshopId) => {
      const mongoose = require('mongoose');
      if (!mongoose.Types.ObjectId.isValid(workshopId)) return;
      socket.join(`workshop:${workshopId}`);
      logger.info(`User ${socket.userId} subscribed to workshop ${workshopId}`);
    });

    // Handle inventory subscription (lab members & admins only)
    socket.on('inventory:subscribe', () => {
      const role = String(socket.userRole || '').toLowerCase();
      if (!['team_member', 'mentor', 'researcher', 'admin'].includes(role)) return;
      socket.join('inventory:updates');
      logger.info(`User ${socket.userId} subscribed to inventory updates`);
    });

    // Handle disconnection
    socket.on('disconnect', (reason) => {
      logger.info(`User ${socket.userId} disconnected: ${reason}`);
    });

    // Handle errors
    socket.on('error', (error) => {
      logger.error(`Socket error for user ${socket.userId}:`, error);
    });
  });

  logger.info('Socket.IO server initialized');
};

// Emit functions for different events
const emitToUser = (userId, event, data) => {
  if (io) {
    io.to(`user:${userId}`).emit(event, data);
    logger.debug(`Emitted ${event} to user ${userId}`);
  }
};

const emitToProject = (projectId, event, data) => {
  if (io) {
    io.to(`project:${projectId}`).emit(event, data);
    logger.debug(`Emitted ${event} to project ${projectId}`);
  }
};

const emitToWorkshop = (workshopId, event, data) => {
  if (io) {
    io.to(`workshop:${workshopId}`).emit(event, data);
    logger.debug(`Emitted ${event} to workshop ${workshopId}`);
  }
};

const emitToRole = (role, event, data) => {
  if (io) {
    io.to(`role:${role}`).emit(event, data);
    logger.debug(`Emitted ${event} to role ${role}`);
  }
};

const emitToAll = (event, data) => {
  if (io) {
    io.emit(event, data);
    logger.debug(`Emitted ${event} to all connected clients`);
  }
};

const emitToInventory = (event, data) => {
  if (io) {
    io.to('inventory:updates').emit(event, data);
    logger.debug(`Emitted ${event} to inventory subscribers`);
  }
};

// Get connected users count
const getConnectedUsersCount = () => {
  if (io) {
    return io.engine.clientsCount;
  }
  return 0;
};

// Get socket instance
const getIO = () => {
  if (!io) {
    throw new Error('Socket.IO not initialized');
  }
  return io;
};

module.exports = {
  setupSocketIO,
  emitToUser,
  emitToProject,
  emitToWorkshop,
  emitToRole,
  emitToAll,
  emitToInventory,
  getConnectedUsersCount,
  getIO,
};
