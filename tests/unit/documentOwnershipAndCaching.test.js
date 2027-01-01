const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const app = require('../../src/server');
const User = require('../../src/models/User');
const Reimbursement = require('../../src/models/Reimbursement');
const ProjectRequest = require('../../src/models/ProjectRequest');
const FabricationOrder = require('../../src/models/FabricationOrder');
const Subrole = require('../../src/models/Subrole');

const SECRET = process.env.JWT_SECRET || 'ci-test-jwt-secret-not-for-production';

function makeToken(user) {
  return jwt.sign(
    { sub: String(user._id), role: user.role, subroles: user.subroles || [], type: 'access' },
    SECRET,
    { expiresIn: '1h' }
  );
}

describe('Document-Level Ownership, Cross-User Isolation, Fabrication Manager RBAC & Cache Headers', () => {
  const userA = {
    _id: new mongoose.Types.ObjectId(),
    email: 'usera@example.com',
    firstName: 'User',
    lastName: 'A',
    role: 'team_member',
    subroles: [],
    isActive: true,
    emailVerified: true,
  };
  const userB = {
    _id: new mongoose.Types.ObjectId(),
    email: 'userb@example.com',
    firstName: 'User',
    lastName: 'B',
    role: 'team_member',
    subroles: [],
    isActive: true,
    emailVerified: true,
  };
  const fabManager = {
    _id: new mongoose.Types.ObjectId(),
    email: 'fab@example.com',
    firstName: 'Fab',
    lastName: 'Manager',
    role: 'team_member',
    subroles: ['fabrication_manager'],
    isActive: true,
    emailVerified: true,
  };

  let tokenA;
  let tokenB;
  let tokenFab;

  beforeEach(() => {
    jest.restoreAllMocks();
    tokenA = makeToken(userA);
    tokenB = makeToken(userB);
    tokenFab = makeToken(fabManager);

    jest.spyOn(User, 'findById').mockImplementation((id) => {
      const str = String(id);
      let found = null;
      if (str === String(userA._id)) found = userA;
      else if (str === String(userB._id)) found = userB;
      else if (str === String(fabManager._id)) found = fabManager;
      return {
        select: () => Promise.resolve(found),
        then: (resolve, reject) => Promise.resolve(found).then(resolve, reject),
      };
      jest.spyOn(Subrole, 'find').mockImplementation(() => ({
      select: () => Promise.resolve([]),
    }));
  });
    jest.spyOn(Subrole, 'find').mockImplementation(() => ({
      select: () => Promise.resolve([]),
    }));
  });

  test('User A cannot modify or withdraw User B reimbursement by ID', async () => {
    const rmbB = {
      _id: new mongoose.Types.ObjectId(),
      memberId: userB._id,
      status: 'submitted',
      amount: 500,
    };
    jest.spyOn(Reimbursement, 'findById').mockResolvedValue(rmbB);

    const putRes = await request(app)
      .put(`/api/reimbursements/${rmbB._id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ amount: 100 });
    expect(putRes.status).toBe(403);
    expect(putRes.headers['cache-control']).toBe('private, no-store');

    const withdrawRes = await request(app)
      .post(`/api/reimbursements/${rmbB._id}/withdraw`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});
    expect(withdrawRes.status).toBe(403);
    jest.spyOn(Subrole, 'find').mockImplementation(() => ({
      select: () => Promise.resolve([]),
    }));
  });

  test('User A cannot read, update, delete, or view audit trail of User B project request', async () => {
    const prB = {
      _id: new mongoose.Types.ObjectId(),
      title: 'Secret Startup',
      submittedBy: userB._id,
      status: 'submitted',
      isDeleted: false,
      getAuditTrail: () => [],
    };
    const makePopulateChain = (val) => {
      const chain = {
        populate: () => chain,
        then: (resolve, reject) => Promise.resolve(val).then(resolve, reject),
      };
      return chain;
    };
    jest.spyOn(ProjectRequest, 'findOne').mockImplementation(() => makePopulateChain(prB));
    jest.spyOn(ProjectRequest, 'findById').mockImplementation(() => makePopulateChain(prB));
    jest.spyOn(ProjectRequest, 'find').mockImplementation(() => ({
      populate: () => ({ populate: () => ({ sort: () => ({ limit: () => ({ skip: () => Promise.resolve([]) }) }) }) }),
    }));
    jest.spyOn(ProjectRequest, 'countDocuments').mockResolvedValue(0);

    const getRes = await request(app)
      .get(`/api/project-requests/${prB._id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(getRes.status).toBe(403);
    expect(getRes.headers['cache-control']).toBe('private, no-store');

    const deleteRes = await request(app)
      .delete(`/api/project-requests/${prB._id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(deleteRes.status).toBe(403);

    const queryRes = await request(app)
      .get(`/api/project-requests?submittedBy=${userB._id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(queryRes.status).toBe(403);
    jest.spyOn(Subrole, 'find').mockImplementation(() => ({
      select: () => Promise.resolve([]),
    }));
  });

  test('User A cannot read User B profile or dashboard by ID', async () => {
    const profileRes = await request(app)
      .get(`/api/users/${userB._id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(profileRes.status).toBe(403);
    expect(profileRes.headers['cache-control']).toBe('private, no-store');

    const dashRes = await request(app)
      .get(`/api/users/${userB._id}/dashboard`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(dashRes.status).toBe(403);
    jest.spyOn(Subrole, 'find').mockImplementation(() => ({
      select: () => Promise.resolve([]),
    }));
  });

  test('Regular user cannot access admin fabrication orders or budget', async () => {
    const ordersRes = await request(app)
      .get('/api/fabrication-orders/admin')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(ordersRes.status).toBe(403);
    expect(ordersRes.headers['cache-control']).toBe('private, no-store');

    const budgetRes = await request(app)
      .get('/api/budget')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(budgetRes.status).toBe(403);
    expect(budgetRes.headers['cache-control']).toBe('private, no-store');
    jest.spyOn(Subrole, 'find').mockImplementation(() => ({
      select: () => Promise.resolve([]),
    }));
  });

  test('Fabrication Manager is restricted to orders & own profile, denied dashboard/payment/refund/delete', async () => {
    const orderId = new mongoose.Types.ObjectId();
    jest.spyOn(FabricationOrder, 'find').mockImplementation(() => ({
      sort: () => ({
        limit: () => ({
          lean: async () => [],
        }),
        lean: async () => [],
      }),
    }));
    jest.spyOn(FabricationOrder, 'countDocuments').mockResolvedValue(0);

    const ordersRes = await request(app)
      .get('/api/fabrication-orders/admin')
      .set('Authorization', `Bearer ${tokenFab}`);
    expect(ordersRes.status).toBe(200);

    const dashRes = await request(app)
      .get('/api/admin/dashboard/summary')
      .set('Authorization', `Bearer ${tokenFab}`);
    expect(dashRes.status).toBe(403);

    const payRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/confirm-payment`)
      .set('Authorization', `Bearer ${tokenFab}`)
      .send({ paymentReference: 'UPI-123' });
    expect(payRes.status).toBe(403);

    const refundRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/refund`)
      .set('Authorization', `Bearer ${tokenFab}`)
      .send({ refundAmount: 100, refundReason: 'test' });
    expect(refundRes.status).toBe(403);

    const deleteRes = await request(app)
      .delete(`/api/fabrication-orders/admin/${orderId}`)
      .set('Authorization', `Bearer ${tokenFab}`);
    expect(deleteRes.status).toBe(403);

    const payConfigRes = await request(app)
      .put('/api/fabrication-orders/admin/payment-config')
      .set('Authorization', `Bearer ${tokenFab}`)
      .send({ paymentQrUrl: 'https://example.com/qr.png' });
    expect(payConfigRes.status).toBe(403);
    jest.spyOn(Subrole, 'find').mockImplementation(() => ({
      select: () => Promise.resolve([]),
    }));
  });
});
