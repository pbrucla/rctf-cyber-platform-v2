import { config } from '@rctf/config'
import { challenges, createDatabase } from '@rctf/db'
import {
  GoodChallengesV2,
  GoodChallengeUpdate,
  GoodChallengeUpdateV2,
  GoodFilesUpload,
  Permissions,
} from '@rctf/types'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import { uploadProvider } from '../../../../apps/api/src/providers/instances/uploads'
import { getApp, request } from '../../app'
import {
  expectResponse,
  generateAuthToken,
  generateRealTestUser,
} from '../../util'

let app: Hono<any>
let token: string
let cleanupUser: () => Promise<void>
const challengeIds: string[] = []
const uploadedKeys: string[] = []

const send = (path: string, method = 'GET', body?: unknown) =>
  request(app, path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

const newChallenge = () => {
  const id = crypto.randomUUID()
  challengeIds.push(id)
  return id
}

const upload = async (name: string, content: Buffer): Promise<string> => {
  const body = await expectResponse(
    await send('/api/v1/admin/upload', 'POST', {
      files: [{ name, data: `data:;base64,${content.toString('base64')}` }],
    }),
    GoodFilesUpload
  )
  const hash = new Bun.SHA256().update(content).digest('hex')
  uploadedKeys.push(`${hash}/${name}`)
  return body.data[0].url
}

const putV1 = async (id: string, data: Record<string, unknown>) =>
  expectResponse(
    await send(`/api/v1/admin/challs/${id}`, 'PUT', { data }),
    GoodChallengeUpdate
  )

// the sizes as the challenges page gets them
const playerSizes = async (id: string): Promise<(number | null)[]> => {
  const body = await expectResponse(
    await send('/api/v2/challs'),
    GoodChallengesV2
  )
  return body.data
    .find((chall: { id: string }) => chall.id === id)
    .files.map((file: { size: number | null }) => file.size)
}

beforeAll(async () => {
  app = await getApp()
  const { user, cleanup } = await generateRealTestUser(
    Permissions.challsRead | Permissions.challsWrite
  )
  cleanupUser = cleanup
  token = await generateAuthToken(user.id)
})

afterAll(async () => {
  const { db } = createDatabase(config.database.sql)
  for (const id of challengeIds) {
    await db.delete(challenges).where(eq(challenges.id, id))
  }
  for (const key of uploadedKeys) {
    await uploadProvider.deleteFile(key)
  }
  await cleanupUser()
})

describe('file sizes of challenges updated through v1', () => {
  test('are resolved from the uploaded files, in order', async () => {
    const id = newChallenge()
    const small = await upload('a &+%#b.txt', Buffer.from('hello'))
    const large = await upload('chall.zip', Buffer.alloc(150_000, 7))
    const empty = await upload('empty.txt', Buffer.alloc(0))

    await putV1(id, {
      files: [
        { name: 'a', url: small },
        { name: 'b', url: large },
        { name: 'c', url: empty },
      ],
    })
    expect(await playerSizes(id)).toEqual([5, 150_000, 0])

    // an update without files keeps them
    await putV1(id, { name: 'Renamed' })
    expect(await playerSizes(id)).toEqual([5, 150_000, 0])
  })

  test('replace the -1 stored by earlier updates', async () => {
    const id = newChallenge()
    const url = await upload('legacy.txt', Buffer.from('legacy'))
    const files = [{ name: 'legacy.txt', url }]

    await expectResponse(
      await send(`/api/v2/admin/challs/${id}`, 'PUT', {
        data: { files: [{ ...files[0], size: -1 }] },
      }),
      GoodChallengeUpdateV2
    )
    expect(await playerSizes(id)).toEqual([-1])

    await putV1(id, { files })
    expect(await playerSizes(id)).toEqual([6])
  })

  test('are unknown for files the provider does not host', async () => {
    const id = newChallenge()
    const url = await upload('hosted.txt', Buffer.from('hosted'))

    await putV1(id, {
      files: [
        { name: 'other host', url: `https://example.com${url}` },
        { name: 'external', url: 'https://example.com/file.zip' },
        { name: 'missing', url: '/uploads/missing/file.zip' },
        { name: 'malformed', url: '/uploads/%E0%A4%A' },
        { name: 'traversal', url: '/uploads/..%2F..%2Fpackage.json' },
      ],
    })
    expect(await playerSizes(id)).toEqual([null, null, null, null, null])
  })

  test('keep a known size of an external file', async () => {
    const id = newChallenge()
    const file = { name: 'external', url: 'https://example.com/file.zip' }

    await expectResponse(
      await send(`/api/v2/admin/challs/${id}`, 'PUT', {
        data: { files: [{ ...file, size: 1234 }] },
      }),
      GoodChallengeUpdateV2
    )
    await putV1(id, { files: [file] })
    expect(await playerSizes(id)).toEqual([1234])
  })

  test('do not fail the update when the lookup fails', async () => {
    const id = newChallenge()
    const url = await upload('flaky.txt', Buffer.from('flaky'))
    const spy = spyOn(uploadProvider, 'getFileInfo').mockRejectedValue(
      new Error('provider down')
    )

    try {
      await putV1(id, { files: [{ name: 'flaky.txt', url }] })
    } finally {
      spy.mockRestore()
    }
    expect(await playerSizes(id)).toEqual([null])
  })
})
