import test from 'node:test'
import assert from 'node:assert/strict'
import { total } from './total.mjs'

test('단품 주문', () => assert.equal(total(10, 1, 3), 13))
test('묶음 주문의 배송비는 한 번만', () => assert.equal(total(10, 3, 3), 33))
