import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const member = {
  id: 'member-test',
  email: 'member@example.test',
  matricule: 'm.test',
  firstName: 'Test',
  role: 'MEMBER',
  permissions: []
};
let claims;
mock.module('../src/services/userService.js', {
  namedExports: {
    authenticateUser: async () => member,
    updateLastLogin: async () => {},
    getUserRole: async () => member.role
  }
});
mock.module('../src/security.js', {
  namedExports: { sanitizeInput: value => value, auditLog: () => {} }
});
mock.module('../src/lib/tokenService.js', {
  namedExports: {
    createTokenPair: value => {
      claims = value;
      return { accessToken: 'test-access', refreshToken: 'test-refresh' };
    },
    verifyToken: () => null
  }
});
const { loginUser } = await import('../src/controllers/authController.js');

test('login tokens use the authenticated account email rather than the typed identifier', async () => {
  for (const identifier of ['m.test', 'MEMBER@example.test', 'access-account@example.test']) {
    let body;
    const res = {
      status(code) { throw new Error(`Unexpected status ${code}`); },
      json(value) { body = value; }
    };
    await loginUser({ body: { email: identifier, password: 'test-only' } }, res);
    assert.equal(claims.email, member.email);
    assert.equal(claims.userId, member.id);
    assert.equal(body.user.email, claims.email);
    assert.equal(body.accessToken, 'test-access');
  }
});
