// Run by releaseNotice in a detached process: node release-check.js <work-directory>
import { npm, refreshLatestRelease } from './release.js';

await refreshLatestRelease(process.argv[2]!, npm);
