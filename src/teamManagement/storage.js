const { BlobServiceClient } = require('@azure/storage-blob');
const { requireState } = require('./run');

function createTeamStorage(env = process.env) {
  const container = BlobServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING)
    .getContainerClient(env.AZURE_STORAGE_CONTAINER_NAME);
  const requestOptions = () => ({ abortSignal: AbortSignal.timeout(7000) });

  return {
    async calendar() {
      const contents = await container.getBlockBlobClient('jolpica/calendar.json')
        .downloadToBuffer(0, undefined, requestOptions());
      return JSON.parse(contents.toString('utf8'));
    },

    async withJournal({ account, teamNo }, use) {
      const blob = container.getBlockBlobClient(`team-management/${account}/team-${teamNo}.json`);
      try {
        await blob.upload('{}', 2, { ...requestOptions(), conditions: { ifNoneMatch: '*' } });
      } catch (error) {
        if (![409, 412].includes(error.statusCode)) throw error;
      }

      const lease = blob.getBlobLeaseClient();
      try {
        await lease.acquireLease(60, requestOptions());
      } catch (error) {
        if (error.statusCode === 409) return { status: 'skipped', reason: 'another_run_active' };
        throw error;
      }
      let lostLease = false;
      let renewal;
      const timer = setInterval(() => {
        if (renewal) return;
        renewal = lease.renewLease(requestOptions()).catch(() => {
          lostLease = true;
        }).finally(() => { renewal = null; });
      }, 15_000);

      try {
        const condition = { conditions: { leaseId: lease.leaseId } };
        const contents = await blob.downloadToBuffer(0, undefined, { ...requestOptions(), ...condition });
        const records = JSON.parse(contents.toString('utf8'));
        return await use({
          read(key) { return records[key]; },
          async write(key, record) {
            requireState(!lostLease, 'journal_lease_lost');
            const updated = JSON.stringify({ ...records, [key]: record });
            await blob.upload(updated, Buffer.byteLength(updated), {
              ...requestOptions(), ...condition, blobHTTPHeaders: { blobContentType: 'application/json' },
            });
            records[key] = record;
          },
        });
      } finally {
        clearInterval(timer);
        await renewal;
        await lease.releaseLease(requestOptions()).catch(() => {});
      }
    },
  };
}

module.exports = { createTeamStorage };
