const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { normalizeStorageLocation } = require('../../src/config/inventoryLocations');
const { normalizeSubrole, hasFullAdminAccess, hasAdminPagePermission } = require('../../src/config/adminPermissions');

jest.mock('../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../src/middleware/auth');
  return {
    ...actual,
    verifyToken: (req, res, next) => {
      if (!req.headers.authorization) {
        return res.status(401).json({ success: false, message: 'Access token required' });
      }
      const id = req.headers['x-test-userid'] || '507f1f77bcf86cd799439011';
      const role = req.headers['x-test-role'] || 'team_member';
      const subroles = String(req.headers['x-test-subroles'] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      req.user = { id, _id: id, role, subroles, email: `${id}@example.com`, firstName: 'Test', lastName: 'User', fullName: 'Test User' };
      next();
    },
    optionalAuth: (req, _res, next) => {
      if (req.headers.authorization) {
        const id = req.headers['x-test-userid'] || '507f1f77bcf86cd799439011';
        const role = req.headers['x-test-role'] || 'team_member';
        const subroles = String(req.headers['x-test-subroles'] || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        req.user = { id, _id: id, role, subroles };
      }
      next();
    },
  };
});

jest.mock('../../src/services/notificationService', () => ({
  createAndSendNotification: jest.fn(async () => ({ success: true })),
}));
jest.mock('../../src/services/budgetService', () => {
  const actual = jest.requireActual('../../src/services/budgetService');
  return {
    ...actual,
    recordLedgerEntry: jest.fn(async () => ({ transaction: { _id: 'tx_mock' }, deduplicated: false })),
  };
});
const mockSendDamageLoss = jest.fn(async () => ({ success: true }));
jest.mock('../../src/services/emailService', () => ({
  sendOverdueCheckoutReminderEmail: (...args) => mockSendOverdue(...args),
  sendDamageLossNotificationEmail: (...args) => mockSendDamageLoss(...args),
}));

const mockSendOverdue = jest.fn(async () => ({ success: true }));
const mockUserFind = jest.fn(() => {
  const managers = [{ _id: '507f1f77bcf86cd799439001', email: 'inv@example.com', firstName: 'Inv', lastName: 'Manager', fullName: 'Inv Manager', role: 'team_member', subroles: ['inventory_manager'] }];
  const resObj = {
    lean: async () => managers,
    then: (resolve, reject) => Promise.resolve(managers).then(resolve, reject),
  };
  return { select: () => resObj, lean: async () => managers, then: (resolve, reject) => Promise.resolve(managers).then(resolve, reject) };
});
jest.mock('../../src/models/User', () => ({
  find: (...args) => mockUserFind(...args),
  findById: jest.fn((id) => {
    const doc = { _id: id, email: `${id}@example.com`, firstName: 'Test', lastName: 'User', fullName: 'Test User' };
    return { select: async () => doc, then: (res) => Promise.resolve(doc).then(res) };
  }),
}));

jest.mock('../../src/models/EquipmentCategory', () => ({
  findById: jest.fn(async () => ({ _id: '507f1f77bcf86cd799439020', name: 'Sensors' })),
  find: jest.fn(() => ({ sort: () => [] })),
}));

const mockEquipmentDocs = [];
function mockQueryLike(value) {
  return {
    session: () => mockQueryLike(value),
    select: () => mockQueryLike(value),
    populate: () => mockQueryLike(value),
    sort: () => mockQueryLike(value),
    skip: () => mockQueryLike(value),
    limit: () => mockQueryLike(value),
    lean: async () => value,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
}
jest.mock('../../src/models/Equipment', () => ({
  find: jest.fn((query = {}) => {
    const items = mockEquipmentDocs.filter((d) => {
      if (query?.condition?.$ne && d.condition === query.condition.$ne) return false;
      if (query?.condition && typeof query.condition === 'string' && d.condition !== query.condition) return false;
      return true;
    });
    return mockQueryLike(items);
  }),
  countDocuments: jest.fn(async () => mockEquipmentDocs.length),
  findById: jest.fn((id) => mockQueryLike(mockEquipmentDocs.find((d) => String(d._id) === String(id)) || null)),
  findByIdAndUpdate: jest.fn((id, update) => {
    const doc = mockEquipmentDocs.find((d) => String(d._id) === String(id)) || null;
    if (doc) {
      if (update?.$inc?.currentQuantity) {
        doc.currentQuantity += update.$inc.currentQuantity;
      }
      if (update?.$push?.checkouts) {
        doc.checkouts.push(update.$push.checkouts);
      }
      if (update?.$set) {
        Object.assign(doc, update.$set);
      }
      for (const [k, v] of Object.entries(update || {})) {
        if (!k.startsWith('$')) doc[k] = v;
      }
    }
    return mockQueryLike(doc);
  }),
  updateOne: jest.fn(async (query, update) => {
    const cid = query?.['checkouts._id'];
    const doc = cid ? mockEquipmentDocs.find((d) => d.checkouts.some((c) => String(c._id) === String(cid))) : null;
    if (!doc) return { modifiedCount: 0 };
    const checkout = doc.checkouts.find((c) => String(c._id) === String(cid));
    if (update?.$set && checkout) {
      for (const [k, v] of Object.entries(update.$set)) {
        if (k.startsWith('checkouts.$.')) checkout[k.slice('checkouts.$.'.length)] = v;
      }
    }
    return { modifiedCount: 1 };
  }),
  findOne: jest.fn((query) => {
    const cid = query?.['checkouts._id'];
    if (cid) {
      return mockQueryLike(mockEquipmentDocs.find((d) => d.checkouts.some((c) => String(c._id) === String(cid))) || null);
    }
    return mockQueryLike(null);
  }),
  findOneAndUpdate: jest.fn((query, update) => {
    const cid = query?.checkouts?.$elemMatch?._id || query?.['checkouts._id'];
    const doc = cid
      ? mockEquipmentDocs.find((d) => d.checkouts.some((c) => String(c._id) === String(cid))) || null
      : mockEquipmentDocs[0] || null;
    if (!doc) return mockQueryLike(null);
    const checkout = cid ? doc.checkouts.find((c) => String(c._id) === String(cid)) : null;
    const expectedStatus = query?.checkouts?.$elemMatch?.status;
    if (expectedStatus && checkout) {
      if (typeof expectedStatus === 'string' && checkout.status !== expectedStatus) return mockQueryLike(null);
      if (Array.isArray(expectedStatus?.$in) && !expectedStatus.$in.includes(checkout.status)) return mockQueryLike(null);
    }
    if (update?.$inc?.currentQuantity) {
      doc.currentQuantity += update.$inc.currentQuantity;
    }
    if (update?.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        if (k.startsWith('checkouts.$.') && checkout) {
          checkout[k.slice('checkouts.$.'.length)] = v;
        } else {
          doc[k] = v;
        }
      }
    }
    return mockQueryLike(doc);
  }),
}));

const mockAudits = [];
jest.mock('../../src/models/InventoryAudit', () => {
  function MockAudit(data) {
    Object.assign(this, { _id: new (require('mongoose').Types.ObjectId)(), createdAt: new Date() }, data);
    this.save = async () => {
      mockAudits.push(this);
      return this;
    };
  }
  MockAudit.find = jest.fn(() => ({ sort: () => ({ limit: () => ({ lean: async () => mockAudits }) }) }));
  MockAudit.create = async (data) => new MockAudit(data).save();
  return MockAudit;
});

const mockDecomms = [];
jest.mock('../../src/models/DecommissionRequest', () => {
  function MockDecomm(data) {
    Object.assign(this, { _id: new (require('mongoose').Types.ObjectId)(), status: 'pending', createdAt: new Date() }, data);
    this.save = async () => {
      const idx = mockDecomms.findIndex((x) => String(x._id) === String(this._id));
      if (idx >= 0) mockDecomms[idx] = this;
      else mockDecomms.push(this);
      return this;
    };
  }
  MockDecomm.find = jest.fn(() => ({ populate: () => ({ sort: () => ({ lean: async () => mockDecomms }) }) }));
  MockDecomm.findOne = jest.fn(async () => null);
  MockDecomm.findById = jest.fn(async (id) => mockDecomms.find((d) => String(d._id) === String(id)) || null);
  MockDecomm.create = async (data) => new MockDecomm(data).save();
  return MockDecomm;
});

const mockReimbursements = [];
jest.mock('../../src/models/Reimbursement', () => {
  function MockReimb(data) {
    Object.assign(
      this,
      {
        _id: new (require('mongoose').Types.ObjectId)(),
        requestId: `RMB-2026-000${mockReimbursements.length + 1}`,
        status: 'submitted',
        createdAt: new Date(),
      },
      data
    );
    this.save = async () => {
      const idx = mockReimbursements.findIndex((x) => String(x._id) === String(this._id));
      if (idx >= 0) mockReimbursements[idx] = this;
      else mockReimbursements.push(this);
      return this;
    };
    this.deleteOne = async () => {
      const idx = mockReimbursements.findIndex((x) => String(x._id) === String(this._id));
      if (idx >= 0) mockReimbursements.splice(idx, 1);
    };
  }
  MockReimb.find = jest.fn((q = {}) => {
    const filtered = mockReimbursements.filter((r) => {
      if (q.userId && String(r.userId) !== String(q.userId)) return false;
      if (q.area && r.area !== q.area) return false;
      return true;
    });
    const chain = {
      sort: () => chain,
      populate: () => chain,
      lean: async () => filtered,
      then: (resolve) => Promise.resolve(filtered).then(resolve),
    };
    return chain;
  });
  MockReimb.findById = jest.fn(async (id) => mockReimbursements.find((r) => String(r._id) === String(id)) || null);
  MockReimb.create = async (data) => new MockReimb(data).save();
  return MockReimb;
});

jest.mock('../../src/models/Project', () => ({ findById: jest.fn(() => ({ select: () => ({ _id: '507f1f77bcf86cd799439071', status: 'completed', name: 'Rover', title: 'Rover' }), then: (res) => Promise.resolve({ _id: '507f1f77bcf86cd799439071', status: 'completed', name: 'Rover', title: 'Rover' }).then(res) })) }));
jest.mock('../../src/models/ProjectComponent', () => ({
  findOne: jest.fn(() => {
    const doc = { _id: '507f1f77bcf86cd799439072', projectId: '507f1f77bcf86cd799439071', equipmentId: '507f1f77bcf86cd799439031', name: 'LiPo 4S', quantity: 2, returnedToLabAt: null, auditTrail: [], save: async function () { return this; } };
    return { session: async () => doc, then: (res) => Promise.resolve(doc).then(res) };
  }),
}));
jest.mock('../../src/models/InventoryTransfer', () => {
  function MockTransfer(data) {
    Object.assign(this, { _id: new (require('mongoose').Types.ObjectId)(), createdAt: new Date() }, data);
    this.save = async () => this;
  }
  MockTransfer.find = jest.fn(() => ({ populate: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }) }));
  MockTransfer.create = async (data) => {
    if (Array.isArray(data)) return data.map((d) => new MockTransfer(d));
    return new MockTransfer(data).save();
  };
  return MockTransfer;
});

const inventoryRouter = require('../../src/routes/inventory');
const projectInventoryRouter = require('../../src/routes/projectInventory');
const reimbursementsRouter = require('../../src/routes/reimbursements');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/inventory', inventoryRouter);
  app.use('/api/inventory', projectInventoryRouter);
  app.use('/api/reimbursements', reimbursementsRouter);
  return app;
}

describe('RBAC, Inventory Checkouts, Audit, Decommission & Reimbursements', () => {
  beforeEach(() => {
    jest.spyOn(mongoose, 'startSession').mockResolvedValue({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    });
    mockEquipmentDocs.length = 0;
    mockAudits.length = 0;
    mockDecomms.length = 0;
    mockReimbursements.length = 0;
    mockSendOverdue.mockClear();
    mockSendDamageLoss.mockClear();

    const eqId = '507f1f77bcf86cd799439031';
    const checkoutsArr = [];
    const origPush = checkoutsArr.push.bind(checkoutsArr);
    checkoutsArr.push = (...entries) => {
      const mapped = entries.map((c) => ({ _id: new mongoose.Types.ObjectId(), ...c }));
      return origPush(...mapped);
    };
    checkoutsArr.id = (cid) => checkoutsArr.find((c) => String(c._id) === String(cid)) || null;
    const eq = {
      _id: eqId,
      name: 'LiPo 4S Battery',
      categoryId: { _id: '507f1f77bcf86cd799439020', name: 'Power' },
      currentQuantity: 5,
      minQuantity: 2,
      unitValue: 2500,
      purchasePrice: 2500,
      condition: 'good',
      safetyTag: 'lithium',
      safetyTags: ['lithium'],
      location: 'Power & Battery Cabinet (LiPo / HV)',
      status: 'available',
      checkouts: checkoutsArr,
      save: async function () { return this; },
      toObject: function () { return { ...this }; },
    };
    mockEquipmentDocs.push(eq);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('Role normalization and full admin access', () => {
    expect(normalizeSubrole('inventory_management')).toBe('inventory_manager');
    expect(hasFullAdminAccess({ role: 'admin' })).toBe(true);
    expect(hasFullAdminAccess({ role: 'team_member', subroles: ['lab_president'] })).toBe(true);
    expect(hasFullAdminAccess({ role: 'team_member', subroles: ['lab_vice_president'] })).toBe(true);
    expect(hasFullAdminAccess({ role: 'team_member', subroles: ['inventory_manager'] })).toBe(false);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['inventory_management'] }, 'inventory')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['unknown_role'] }, 'inventory')).toBe(false);
    expect(normalizeStorageLocation('Drone')).toBe('Main Lab — Rack C (Motors & Mechanical)');
  });

  test('Member equipment listing hides unitValue/purchasePrice/checkouts', async () => {
    const app = makeApp();
    const res = await request(app).get('/api/inventory/equipment');
    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0].unitValue).toBeUndefined();
    expect(res.body.data.items[0].purchasePrice).toBeUndefined();
    expect(res.body.data.items[0].checkouts).toBeUndefined();
  });

  test('Checkout request -> approve -> issue -> return -> extension -> damage/loss -> overdue reminder deduplication', async () => {
    const app = makeApp();
    const eqId = '507f1f77bcf86cd799439031';
    const memberHeaders = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439099', 'x-test-role': 'team_member' };
    const invHeaders = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439001', 'x-test-role': 'team_member', 'x-test-subroles': 'inventory_management' };

    const addUtcDaysIso = (days) => {
      const date = new Date();
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };
    const expectedReturnDate = addUtcDaysIso(7);
    const requestedDueDate = addUtcDaysIso(14);
    const incidentDate = addUtcDaysIso(-1);

    // Safety acknowledgement and expectedReturnDate required
    const badReq1 = await request(app).post(`/api/inventory/equipment/${eqId}/request`).set(memberHeaders).send({ quantity: 1 });
    expect(badReq1.status).toBe(400);

    const badReq2 = await request(app).post(`/api/inventory/equipment/${eqId}/request`).set(memberHeaders).send({
      quantity: 2,
      expectedReturnDate,
      safetyAcknowledged: false,
    });
    expect(badReq2.status).toBe(400);

    const okReq = await request(app).post(`/api/inventory/equipment/${eqId}/request`).set(memberHeaders).send({
      quantity: 2,
      expectedReturnDate,
      reason: 'Rover testing',
      safetyAcknowledged: true,
    });
    expect(okReq.status).toBe(201);
    expect(mockEquipmentDocs[0].currentQuantity).toBe(5); // Request does NOT deduct stock
    const checkoutId = okReq.body.data.checkout._id;

    // Member cannot approve or return
    const memberApprove = await request(app).post(`/api/inventory/checkouts/${checkoutId}/approve`).set(memberHeaders);
    expect(memberApprove.status).toBe(403);
    const memberReturn = await request(app).put(`/api/inventory/equipment/${eqId}/return`).set(memberHeaders).send({ checkoutId, returnCondition: 'good' });
    expect(memberReturn.status).toBe(403);

    // Inventory manager approves & issues -> stock drops to 3
    expect((await request(app).post(`/api/inventory/checkouts/${checkoutId}/approve`).set(invHeaders)).status).toBe(200);
    expect((await request(app).post(`/api/inventory/checkouts/${checkoutId}/issue`).set(invHeaders)).status).toBe(200);
    expect(mockEquipmentDocs[0].currentQuantity).toBe(3);

    // Member requests extension & reports damage/loss
    expect((await request(app).post(`/api/inventory/checkouts/${checkoutId}/extension`).set(memberHeaders).send({ requestedDueDate, reason: 'Need extra week' })).status).toBe(200);
    expect((await request(app).post(`/api/inventory/checkouts/${checkoutId}/damage-loss`).set(memberHeaders).send({ type: 'damaged', reason: 'Cell puffed', incidentDate })).status).toBe(200);
    expect(mockSendDamageLoss).toHaveBeenCalled();

    // Overdue reminder deduplication (3+ days past due)
    mockEquipmentDocs[0].checkouts[0].expectedReturnDate = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    mockEquipmentDocs[0].checkouts[0].status = 'checked_out';
    const rem1 = await request(app).post('/api/inventory/checkouts/send-overdue-reminders').set(invHeaders);
    expect(rem1.status).toBe(200);
    expect(rem1.body.data.sentCount).toBe(1);
    const rem2 = await request(app).post('/api/inventory/checkouts/send-overdue-reminders').set(invHeaders);
    expect(rem2.body.data.sentCount).toBe(0); // Deduplicated

    // Return restores stock and updates condition if damaged
    const ret = await request(app).put(`/api/inventory/equipment/${eqId}/return`).set(invHeaders).send({
      checkoutId,
      returnCondition: 'damaged',
      returnNotes: 'Swollen cell',
    });
    expect(ret.status).toBe(200);
    expect(mockEquipmentDocs[0].currentQuantity).toBe(5);
    expect(mockEquipmentDocs[0].condition).toBe('damaged');
  });

  test('GET /api/inventory/checkouts/my requires auth and returns items array', async () => {
    const app = makeApp();
    const unauth = await request(app).get('/api/inventory/checkouts/my');
    expect(unauth.status).toBe(401);

    // Mock aggregate for queryCheckouts
    const Equipment = require('../../src/models/Equipment');
    Equipment.aggregate = jest.fn(async () => [{ metadata: [{ total: 0 }], items: [] }]);
    const memberHeaders = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439099', 'x-test-role': 'team_member' };
    const emptyRes = await request(app).get('/api/inventory/checkouts/my?limit=50').set(memberHeaders);
    expect(emptyRes.status).toBe(200);
    expect(Array.isArray(emptyRes.body.data.items)).toBe(true);
    expect(emptyRes.body.data.items).toHaveLength(0);

    Equipment.aggregate = jest.fn(async () => [{
      metadata: [{ total: 1 }],
      items: [{ _id: 'c1', equipmentId: '507f1f77bcf86cd799439031', equipmentName: 'LiPo 4S Battery', quantity: 1, status: 'requested' }],
    }]);
    const listRes = await request(app).get('/api/inventory/checkouts/my?limit=50').set(memberHeaders);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.items).toHaveLength(1);
    expect(listRes.body.data.items[0].equipmentName).toBe('LiPo 4S Battery');
  });

  test('Audit variance and dual-approval decommission workflow', async () => {
    const app = makeApp();
    const eqId = '507f1f77bcf86cd799439031';
    const invHeaders = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439001', 'x-test-role': 'team_member', 'x-test-subroles': 'inventory_manager' };
    const finHeaders = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439002', 'x-test-role': 'team_member', 'x-test-subroles': 'finance_manager' };

    // Direct decommission via PUT rejected
    const directDecomm = await request(app).put(`/api/inventory/equipment/${eqId}`).set(invHeaders).send({ condition: 'decommissioned' });
    expect(directDecomm.status).toBe(400);

    // Monthly audit calculates variance <= 3% target
    const auditRes = await request(app).post('/api/inventory/audits').set(invHeaders).send({
      auditMonth: '2026-12',
      witnessName: 'Lab Witness',
      items: [{ equipmentId: eqId, countedQuantity: 5 }],
    });
    expect(auditRes.status).toBe(201);
    expect(auditRes.body.data.audit.overallVariancePercent).toBe(0);
    expect(auditRes.body.data.audit.withinTarget).toBe(true);

    // Dual approval decommission
    const reqDecomm = await request(app).post(`/api/inventory/equipment/${eqId}/decommission-request`).set(invHeaders).send({ reason: 'End of life' });
    expect(reqDecomm.status).toBe(201);
    const decId = reqDecomm.body.data.request._id;

    const app1 = await request(app).post(`/api/inventory/decommission-requests/${decId}/approve`).set(invHeaders);
    expect(app1.status).toBe(200);
    expect(app1.body.data.request.status).toBe('pending'); // Not yet approved by Finance Manager
    expect(mockEquipmentDocs[0].condition).toBe('good');

    const app2 = await request(app).post(`/api/inventory/decommission-requests/${decId}/approve`).set(finHeaders);
    expect(app2.status).toBe(200);
    expect(app2.body.data.request.status).toBe('approved');
    expect(mockEquipmentDocs[0].condition).toBe('decommissioned');
  });

  test('Project inventory return-to-lab restores General Lab stock for completed projects', async () => {
    const app = makeApp();
    const invHeaders = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439001', 'x-test-role': 'team_member', 'x-test-subroles': 'inventory_manager' };
    const res = await request(app).post('/api/inventory/projects/507f1f77bcf86cd799439071/components/507f1f77bcf86cd799439072/return-to-lab').set(invHeaders).send({ equipmentId: '507f1f77bcf86cd799439031', notes: 'Project finished' });
    expect(res.status).toBe(200);
    expect(mockEquipmentDocs[0].currentQuantity).toBe(7);
  });

  test('Reimbursement thresholds, mandatory bill, self-approval prevention, and mark-paid', async () => {
    const app = makeApp();
    const member1 = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439051', 'x-test-role': 'team_member' };
    const member2 = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439052', 'x-test-role': 'team_member' };
    const projMgr = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439061', 'x-test-role': 'team_member', 'x-test-subroles': 'project_manager' };
    const finMgr = { Authorization: 'Bearer tok', 'x-test-userid': '507f1f77bcf86cd799439062', 'x-test-role': 'team_member', 'x-test-subroles': 'finance_manager' };

    // Missing bill rejected
    const noBill = await request(app).post('/api/reimbursements').set(member1).send({
      areaType: 'project',
      amount: 1500,
      purchaseDate: '2026-12-01',
      description: 'Screws',
    });
    expect(noBill.status).toBe(400);

    // >2000 requires area manager then finance manager
    const highCreate = await request(app).post('/api/reimbursements').set(member1).send({
      areaType: 'project',
      amount: 3500,
      purchaseDate: '2026-12-01',
      description: 'Motor driver',
      billUrl: 'https://res.cloudinary.com/demo/image/upload/bill.jpg',
    });
    expect(highCreate.status).toBe(201);
    const highId = highCreate.body.data.item._id;

    // Member 2 cannot edit Member 1's reimbursement
    const otherEdit = await request(app).put(`/api/reimbursements/${highId}`).set(member2).send({ amount: 3000 });
    expect(otherEdit.status).toBe(403);

    // Finance manager cannot approve >2000 before area manager
    const finEarly = await request(app).post(`/api/reimbursements/${highId}/approve`).set(finMgr);
    expect(finEarly.status).toBe(403);

    // Self-approval prevented
    const finSelf = await request(app).post('/api/reimbursements').set(finMgr).send({
      areaType: 'general',
      amount: 800,
      purchaseDate: '2026-12-01',
      description: 'USB-C cables',
      billUrl: 'https://res.cloudinary.com/demo/image/upload/bill2.jpg',
    });
    const selfId = finSelf.body.data.item._id;
    expect((await request(app).post(`/api/reimbursements/${selfId}/approve`).set(finMgr)).status).toBe(403);

    // Area manager approves highId -> Finance manager approves -> Finance manager marks paid
    expect((await request(app).post(`/api/reimbursements/${highId}/approve`).set(projMgr)).status).toBe(200);
    expect((await request(app).post(`/api/reimbursements/${highId}/approve`).set(finMgr)).status).toBe(200);
    const markPaid = await request(app).post(`/api/reimbursements/${highId}/pay`).set(finMgr).send({
      paidDate: '2026-12-10',
      paymentReference: 'UPI-998877',
    });
    expect(markPaid.status).toBe(200);
    expect(markPaid.body.data.item.status).toBe('paid');
    expect(markPaid.body.data.item.paymentReference).toBe('UPI-998877');
  });
});
