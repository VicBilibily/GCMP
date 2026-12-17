import console from 'node:console';
import process from 'node:process';
import timers from 'node:timers';
import { DefaultArtifactClient } from '@actions/artifact';

export async function waitForPagesArtifact(client, artifactId) {
    if (!/^[1-9]\d*$/.test(artifactId)) {
        throw new Error('Missing or invalid upload-pages-artifact output: artifact_id');
    }

    let timer;
    const timeout = new Promise((_, reject) => {
        timer = timers.setTimeout(() => {
            reject(new Error(`Timed out after 60s waiting for github-pages ID ${artifactId}`));
        }, 60_000);
    });
    try {
        for (;;) {
            // 与 deploy-pages 一样查询当前运行的内部列表，不使用 REST 的 findBy。
            const { artifacts } = await Promise.race([client.listArtifacts(), timeout]);
            const pages = artifacts.filter(artifact => artifact.name === 'github-pages');
            if (pages.length === 1 && String(pages[0].id) === artifactId) {
                console.log(`github-pages ID ${artifactId} is ready.`);
                return;
            }
            const ids = pages.map(artifact => artifact.id).join(', ') || 'none';
            console.log(`Waiting for github-pages ID ${artifactId}; matching IDs: ${ids}.`);
            await Promise.race([timers.promises.setTimeout(3000), timeout]);
        }
    } finally {
        timers.clearTimeout(timer);
    }
}

if (import.meta.main) {
    try {
        await waitForPagesArtifact(new DefaultArtifactClient(), process.env.INPUT_ARTIFACT_ID);
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}
