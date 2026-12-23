import { definePlugin } from '@spaces/sdk'
import { boxSource } from './box.ts'
import { manifest } from './manifest.ts'

/** None: the plugin is its storage source, driven by core per bound folder. */
export const jobs = {}

export default definePlugin({ manifest, jobs, storageSource: boxSource })
