import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { Public, TraceContext } from '@finfusion/platform';

class EchoDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  count?: number;
}

@ApiTags('hello')
@Controller('hello')
export class HelloController {
  /** Public health-style greeting that returns the current traceId. */
  @Public()
  @Get()
  @ApiOperation({ summary: 'Greeting + current traceId (proves trace propagation)' })
  hello(): { message: string; traceId: string; demoMode: boolean } {
    return {
      message: 'FinFusion platform template is alive.',
      traceId: TraceContext.traceId(),
      demoMode: (process.env.DEMO_MODE ?? 'true') === 'true',
    };
  }

  /** Demonstrates strict validation + uniform error envelope. */
  @Public()
  @Post('echo')
  @ApiOperation({ summary: 'Validates input and echoes it (demonstrates error envelope)' })
  echo(@Body() body: EchoDto): { count: number; traceId: string } {
    const count = body.count ?? 1;
    return { count, traceId: TraceContext.traceId() };
  }

  /** Demonstrates a domain error rendered into the uniform envelope. */
  @Public()
  @Get('boom')
  @ApiOperation({ summary: 'Throws a domain error (demonstrates error rendering)' })
  boom(): never {
    throw new DomainError(ErrorCode.NOT_FOUND, 'This resource does not exist (on purpose).');
  }
}
