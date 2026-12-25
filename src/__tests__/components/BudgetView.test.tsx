/**
 * BudgetView — change orders tab.
 *
 * The tab sent the field names of a route that no longer exists, so the API
 * dropped the amount and days, and its list and status buttons did nothing.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import React from 'react'
import { BudgetView } from '../../components/BudgetView'
import { useBizStore } from '../../modules/biz/store'

const PROJECT = '30000000-0000-4000-8000-000000000001'
const DRAFT = {
  id: '40000000-0000-4000-8000-000000000001', coNumber: 7, type: 'cost', title: 'Upsize switchgear',
  reason: 'Owner request', costImpact: 12500, scheduleImpactDays: 6, status: 'draft',
}

let posts: { url: string; body: unknown }[]
let postReply: { ok: boolean; status: number; json: () => Promise<unknown> }

beforeEach(() => {
  posts = []
  postReply = { ok: true, status: 201, json: async () => ({ changeOrder: DRAFT }) }
  useBizStore.setState(s => ({ biz: { ...s.biz, projects: [{ id: PROJECT, name: 'Compressor station' }] } }) as never)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push({ url, body: JSON.parse(String(init.body)) }); return postReply }
    const body = url.endsWith('/change-orders') ? { items: [DRAFT], total: 1 }
      : url.endsWith('/items') ? { items: [] }
      : { budget: { id: 'b1', currency: 'USD' }, rollup: null }
    return { ok: true, status: 200, json: async () => body }
  }))
})
afterEach(() => { vi.unstubAllGlobals(); useBizStore.getState().reset() })

async function openTab(): Promise<void> {
  render(<BudgetView />)
  fireEvent.click(screen.getByRole('button', { name: 'Change Orders' }))
  await screen.findByText('Upsize switchgear')
}

describe('BudgetView change orders', () => {
  it('lists what the API returns', async () => {
    await openTab()
    for (const text of ['CO-007', 'Cost', 'Owner request', '$12,500', '6']) expect(screen.getByText(text)).toBeTruthy()
  })

  it('saves the amount and days under the names the API reads', async () => {
    await openTab()
    fireEvent.click(screen.getByRole('button', { name: '+ Change Order' }))
    fireEvent.change(screen.getByPlaceholderText('Title'), { target: { value: 'Added UPS' } })
    fireEvent.change(screen.getByPlaceholderText('Amount'), { target: { value: '80000' } })
    fireEvent.change(screen.getByPlaceholderText('Schedule days'), { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByPlaceholderText('Title')).toBeNull())
    expect(posts).toEqual([{
      url: `/api/v1/projects/${PROJECT}/change-orders`,
      body: { type: 'scope', title: 'Added UPS', description: '', reason: 'Owner request', costImpact: 80000, scheduleImpactDays: 3 },
    }])
  })

  it('submits through the submit route', async () => {
    await openTab()
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => expect(posts.map(p => p.url)).toEqual([`/api/v1/change-orders/${DRAFT.id}/submit`]))
  })

  it('says so when a save is refused, and keeps the form open', async () => {
    postReply = { ok: false, status: 400, json: async () => ({ error: 'title is required' }) }
    await openTab()
    fireEvent.click(screen.getByRole('button', { name: '+ Change Order' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toBe('title is required')
    expect(screen.getByPlaceholderText('Title')).toBeTruthy()
  })
})
