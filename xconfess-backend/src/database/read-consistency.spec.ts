import { DataSource } from 'typeorm';
import { primaryQueryRunner } from './read-consistency';

describe('read-after-write policy (#2544)', () => {
  it('routes read-after-write reads to the primary, not a replica', () => {
    const runner = { release: jest.fn() };
    const createQueryRunner = jest.fn().mockReturnValue(runner);
    const dataSource = { createQueryRunner } as unknown as DataSource;

    expect(primaryQueryRunner(dataSource)).toBe(runner);
    expect(createQueryRunner).toHaveBeenCalledWith('master');
  });
});
