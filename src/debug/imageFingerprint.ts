import { createHash } from 'crypto';
import { ChannelOrder, DapImageDataSource, ScalarType } from '../core/visualization';
import { DapClient } from './dapClient';
import { readDapImageRegion } from './imageRegion';

const MAX_SAMPLE_COLUMNS = 16;
const MAX_SAMPLE_ROWS = 8;

export interface FingerprintImageDescriptor {
    width: number;
    height: number;
    channels: number;
    dtype: ScalarType;
    channelOrder: ChannelOrder;
    dataSource: DapImageDataSource;
}

export async function fingerprintDapImage(
    dap: DapClient,
    image: FingerprintImageDescriptor
): Promise<string | null> {
    const stepX = Math.max(1, Math.ceil(image.width / MAX_SAMPLE_COLUMNS));
    const stepY = Math.max(1, Math.ceil(image.height / MAX_SAMPLE_ROWS));
    const width = Math.ceil(image.width / stepX);
    const height = Math.ceil(image.height / stepY);
    const bytes = await readDapImageRegion(
        dap,
        image.dataSource,
        { x: 0, y: 0, width, height, stepX, stepY },
        image.channels,
        image.dtype
    );
    if (!bytes) { return null; }

    const hash = createHash('sha256');
    hash.update(`${image.width}x${image.height}:${image.channels}:${image.dtype}:${image.channelOrder}:`);
    hash.update(bytes);
    return hash.digest('hex').slice(0, 24);
}
