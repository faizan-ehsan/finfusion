import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '@finfusion/platform';
import { TokenService } from './token.service.js';

@ApiTags('jwks')
@Controller('.well-known')
export class JwksController {
  constructor(private readonly tokens: TokenService) {}

  @Public()
  @Get('jwks.json')
  @ApiOperation({ summary: 'JSON Web Key Set for verifying FinFusion access tokens' })
  jwks() {
    return this.tokens.getJwks();
  }
}
