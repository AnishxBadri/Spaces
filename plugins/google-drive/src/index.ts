import { definePlugin } from '@spaces/sdk'
import { driveSource } from './drive.ts'
import { manifest } from './manifest.ts'

/** None: the plugin is its storage source, driven by core per bound folder. */
export const jobs = {}

export default definePlugin({ manifest, jobs, storageSource: driveSource })
