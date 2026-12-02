import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { WORKER_URL, TEST_DOMAIN } from '../../fixtures/test-helpers';

test.describe('Admin New Address', () => {
  test('should return address_id in response', async ({ request }) => {
    const uniqueName = `admin-test${Date.now()}`;
    const res = await request.post(`${WORKER_URL}/admin/new_address`, {
      data: { name: uniqueName, domain: TEST_DOMAIN },
    });

    expect(res.ok()).toBe(true);
    const body = await res.json();

    expect(body.address).toContain('@' + TEST_DOMAIN);
    expect(body.jwt).toBeTruthy();
    expect(body.address_id).toBeGreaterThan(0);
    expect(typeof body.address_id).toBe('number');
  });

  test('并发重复提交返回同一批 6 至 9 位字母数字邮箱', async ({ request }) => {
    const requestIds = Array.from({ length: 5 }, () => randomUUID());
    const options = { headers: { 'x-admin-auth': 'e2e-admin-pass' }, data: { domain: TEST_DOMAIN, requestIds } };
    const url = `${WORKER_URL}/admin/batch_addresses`;
    const [first, retry] = await Promise.all([request.post(url, options), request.post(url, options)]);
    expect(first.ok()).toBe(true);
    expect(retry.ok()).toBe(true);
    const { entries } = await first.json();
    expect((await retry.json()).entries).toEqual(entries);
    expect(entries).toHaveLength(requestIds.length);
    const addresses = new Set<string>();
    for (const { address, read_token } of entries) {
      const [name, domain] = address.split('@');
      expect(domain).toBe(TEST_DOMAIN);
      expect(name).toMatch(/^[a-z0-9]{6,9}$/);
      expect(name).toMatch(/[a-z]/);
      expect(name).toMatch(/\d/);
      addresses.add(address);
      const inbox = await request.get(`${WORKER_URL}/open_api/shared_inbox`, { headers: { Authorization: 'Bearer ' + read_token } });
      expect(inbox.ok()).toBe(true);
      expect((await inbox.json()).address).toBe(address);
    }
    expect(addresses.size).toBe(requestIds.length);
  });
});
