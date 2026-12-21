const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createSessions}=require('../lib/session');
test('signed session tokens are scoped to the signing key and cannot be altered',()=>{
  const issuer=createSessions('test-signing-key'),other=createSessions('other-key');
  const token=issuer.issue('user-123456','user');
  assert.equal(issuer.verify(token).id,'user-123456');
  assert.equal(other.verify(token),null);
  assert.equal(issuer.verify(token+'x'),null);
  assert.equal(issuer.verify('invalid'),null);
  assert.equal(issuer.verify(null),null);
});
