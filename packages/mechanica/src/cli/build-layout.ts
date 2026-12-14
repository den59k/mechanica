import { join } from 'node:path'

/** Only clientDir is copied to the public site. SSR can emit arbitrary chunks. */
export function buildLayout(cwd: string) {
  const dist = join(cwd, 'dist')
  const serverDir = join(dist, 'server')
  return {
    dist,
    clientDir: join(dist, 'client'),
    serverDir,
    serverEntry: join(serverDir, 'ssr.js'),
  }
}
