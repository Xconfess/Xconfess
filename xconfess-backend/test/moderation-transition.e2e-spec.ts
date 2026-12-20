import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { AdminGuard } from '../src/auth/admin.guard';
import { JwtAuthGuard } from '../src/auth/jwt-auth.guard';
import { ModerationController } from '../src/moderation/moderation.controller';
import { ModerationRepositoryService } from '../src/moderation/moderation-repository.service';
import { AiModerationService } from '../src/moderation/ai-moderation.service';
import { ModerationStatus } from '../src/moderation/ai-moderation.service';
import {
  InvalidModerationTransitionError,
  TerminalModerationTransitionError,
} from '../src/moderation/moderation-state-machine';

class FakeJwtAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const token = req.headers.authorization;
    if (!token) throw new UnauthorizedException('Unauthorized');

    if (token === 'Bearer admin-token') {
      req.user = { id: 'admin-1', role: 'admin' };
      return true;
    }
    if (token === 'Bearer moderator-token') {
      req.user = { id: 'mod-1', role: 'moderator' };
      return true;
    }
    throw new UnauthorizedException('Unauthorized');
  }
}

describe('Moderation transitions (e2e)', () => {
  let app: INestApplication;
  const transitionState = jest.fn();

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [ModerationController],
      providers: [
        AdminGuard,
        {
          provide: JwtAuthGuard,
          useClass: FakeJwtAuthGuard,
        },
        {
          provide: ModerationRepositoryService,
          useValue: { transitionState },
        },
        {
          provide: AiModerationService,
          useValue: {},
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeJwtAuthGuard)
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  beforeEach(() => {
    transitionState.mockReset();
  });

  afterAll(async () => {
    await app.close();
  });

  const body = (nextState: ModerationStatus, allowReopen?: boolean) => ({
    nextState,
    reason: 'manual review decision',
    ...(allowReopen === undefined ? {} : { allowReopen }),
  });

  it('passes a valid transition through to the repository', async () => {
    transitionState.mockResolvedValue({ id: 'log-1' });

    await request(app.getHttpServer())
      .patch('/admin/moderation/log-1/transition')
      .set('Authorization', 'Bearer admin-token')
      .send(body(ModerationStatus.ESCALATED))
      .expect(200);

    expect(transitionState).toHaveBeenCalledWith(
      'log-1',
      ModerationStatus.ESCALATED,
      { id: 'admin-1' },
      'manual review decision',
      undefined,
      { allowReopen: false },
    );
  });

  it('rejects a transition out of a terminal state without an override', async () => {
    transitionState.mockRejectedValue(
      new TerminalModerationTransitionError(
        ModerationStatus.RESOLVED,
        ModerationStatus.FLAGGED,
      ),
    );

    await request(app.getHttpServer())
      .patch('/admin/moderation/log-1/transition')
      .set('Authorization', 'Bearer admin-token')
      .send(body(ModerationStatus.FLAGGED))
      .expect(400);
  });

  it('rejects an invalid transition', async () => {
    transitionState.mockRejectedValue(
      new InvalidModerationTransitionError(
        ModerationStatus.PENDING,
        ModerationStatus.HIDDEN,
      ),
    );

    await request(app.getHttpServer())
      .patch('/admin/moderation/log-1/transition')
      .set('Authorization', 'Bearer admin-token')
      .send(body(ModerationStatus.HIDDEN))
      .expect(400);
  });

  it('denies a reopen requested by a non-admin role', async () => {
    await request(app.getHttpServer())
      .patch('/admin/moderation/log-1/transition')
      .set('Authorization', 'Bearer moderator-token')
      .send(body(ModerationStatus.FLAGGED, true))
      .expect(403);

    expect(transitionState).not.toHaveBeenCalled();
  });
});
