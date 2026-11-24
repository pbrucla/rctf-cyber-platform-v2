import type { ChallengeFile } from '@rctf/db'
import { UpdateChallengeRoute } from '@rctf/types'
import {
  createDefaultFlag,
  getFirstDefaultFlag,
} from '../../../../providers/flags'
import { uploadProvider } from '../../../../providers/instances/uploads'
import {
  getPrivateChallenge,
  upsertChallenge,
} from '../../../../services/challenges'
import {
  applyChallengeConfigChange,
  scoringConfigChanged,
} from '../../../../services/solve-points'
import { forceLeaderboardUpdate } from '../../../../workers'
import adminGroup from '../group'

adminGroup.route(UpdateChallengeRoute, async ({ res, ctx, params, body }) => {
  const { flag, ...bodyData } = body.data

  const before = await getPrivateChallenge(ctx.var.db, params.id)

  // v1 clients don't send file sizes, so look them up in the upload provider
  const resolveFileSize = async (url: string): Promise<number | undefined> => {
    try {
      const size = await uploadProvider.getFileSizeByUrl(url)
      if (size !== null) {
        return size
      }
    } catch (err) {
      // the size is only cosmetic, don't fail the whole update because of it
      ctx.var.logger.warn({ err, url }, 'failed to look up file size')
    }

    const known = before?.data.files.find(file => file.url === url)?.size
    return known !== undefined && known >= 0 ? known : undefined
  }

  const files: ChallengeFile[] | undefined =
    body.data.files &&
    (await Promise.all(
      body.data.files.map(async file => ({
        ...file,
        size: await resolveFileSize(file.url),
      }))
    ))

  const updated = await upsertChallenge(ctx.var.db, params.id, {
    ...bodyData,
    flags:
      flag === undefined
        ? undefined
        : flag === ''
          ? []
          : [createDefaultFlag(flag)],
    files,
  })
  if (before && scoringConfigChanged(before.data, updated.data)) {
    await applyChallengeConfigChange(
      ctx.var.db,
      ctx.var.redis,
      ctx.var.logger,
      params.id
    )
  }
  forceLeaderboardUpdate(ctx.var.redis)
  return res.goodChallengeUpdate({
    id: updated.id,
    ...updated.data,
    flag: getFirstDefaultFlag(updated.data.flags),
  })
})
