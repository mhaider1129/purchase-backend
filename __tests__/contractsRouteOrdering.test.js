jest.mock('../middleware/authMiddleware', () => ({ authenticateUser: (req, res, next) => next() }));
jest.mock('../middleware/upload', () => ({ any: () => (req, res, next) => next() }));
jest.mock('../controllers/contractGovernanceController', () => ({
  getContractHealth: jest.fn(),
  updateContractGovernanceFields: jest.fn(),
}));
jest.mock('../controllers/contractsController', () => new Proxy({}, { get: () => jest.fn() }));

const contractsRouter = require('../routes/contracts');

function flatten(router, base = '') {
  const out = [];
  for (const layer of router.stack) {
    if (layer.route) {
      out.push({
        path: `${base}${layer.route.path}`,
        methods: Object.keys(layer.route.methods),
      });
      continue;
    }

    if (layer.name === 'router' && layer.handle && layer.handle.stack) {
      out.push(...flatten(layer.handle, base));
    }
  }
  return out;
}

describe('contracts route ordering', () => {
  test('static risk/dashboard routes are registered before dynamic :id/risk', () => {
    const routes = flatten(contractsRouter).filter((r) => r.methods.includes('get'));
    const paths = routes.map((r) => r.path);

    const dashboardRiskIndex = paths.indexOf('/dashboard/risk');
    const riskHighIndex = paths.indexOf('/risk/high');
    const dynamicRiskIndex = paths.indexOf('/:id/risk');

    expect(dashboardRiskIndex).toBeGreaterThanOrEqual(0);
    expect(riskHighIndex).toBeGreaterThanOrEqual(0);
    expect(dynamicRiskIndex).toBeGreaterThanOrEqual(0);
    expect(dashboardRiskIndex).toBeLessThan(dynamicRiskIndex);
    expect(riskHighIndex).toBeLessThan(dynamicRiskIndex);
  });

  test('due-soon obligations route is registered before dynamic obligation route', () => {
    const routes = flatten(contractsRouter).filter((r) => r.methods.includes('get'));
    const paths = routes.map((r) => r.path);

    const obligationsDueSoonIndex = paths.indexOf('/obligations/due-soon');
    const obligationsIdIndex = paths.indexOf('/:id/obligations/:obligationId');

    expect(obligationsDueSoonIndex).toBeGreaterThanOrEqual(0);
    expect(obligationsIdIndex).toBeGreaterThanOrEqual(0);
    expect(obligationsDueSoonIndex).toBeLessThan(obligationsIdIndex);
  });
});
test('Word templates require contract management and accept only the supported types', () => {
  const layer = contractsRouter.stack.find(entry => entry.route?.path === '/word-templates/v1/:type');
  const serve = layer.route.stack.at(-1).handle;
  const res = { set: jest.fn(), sendFile: jest.fn() };
  const next = jest.fn();

  serve({ user: { hasPermission: () => false }, params: { type: 'sla' } }, res, next);
  expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ statusCode: 403 }));
  serve({ user: { hasPermission: () => true }, params: { type: '../private' } }, res, next);
  expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ statusCode: 404 }));
  expect(res.sendFile).not.toHaveBeenCalled();

  const before = process.env.CONTRACT_WORD_TEMPLATES_DIR;
  try {
    process.env.CONTRACT_WORD_TEMPLATES_DIR = require('path').resolve('private-templates');
    serve({ user: { hasPermission: code => code === 'contracts.manage' }, params: { type: 'sla' } }, res, next);
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(res.sendFile).toHaveBeenCalledWith('sla.docx', {
      root: require('path').join(process.env.CONTRACT_WORD_TEMPLATES_DIR, 'v1'),
    }, expect.any(Function));
  } finally {
    if (before === undefined) delete process.env.CONTRACT_WORD_TEMPLATES_DIR;
    else process.env.CONTRACT_WORD_TEMPLATES_DIR = before;
  }
});
