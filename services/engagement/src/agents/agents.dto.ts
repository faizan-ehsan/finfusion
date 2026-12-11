import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/*
 * Request shapes for the agent network. Types and lengths only — the rules
 * (who may apply, what must be present to submit, step-ups, float limits) are in
 * `AgentsService`, which names the field and the rule in its refusal.
 */

export class AgentApplicationDto {
  @ApiPropertyOptional({ example: 'Raza General Store' }) @IsOptional() @IsString() @MaxLength(120) businessName?: string;
  @ApiPropertyOptional({ example: 'Shop 12, Main Bazaar, Model Town' }) @IsOptional() @IsString() @MaxLength(300) shopAddress?: string;
  @ApiPropertyOptional({ example: 'Lahore' }) @IsOptional() @IsString() @MaxLength(80) city?: string;
  @ApiPropertyOptional({ example: '0300 1234567', description: 'A Pakistani mobile number' }) @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @ApiPropertyOptional({ enum: ['agent', 'super_agent'], description: 'A super-agent runs a network of sub-agents; a reviewer decides' })
  @IsOptional()
  @IsIn(['agent', 'super_agent'])
  requestedKind?: 'agent' | 'super_agent';
}

export class AgentDocumentDto {
  @ApiProperty({ enum: ['cnic_front', 'cnic_back', 'shop_photo'] }) @IsString() @IsIn(['cnic_front', 'cnic_back', 'shop_photo']) kind!: string;
}

export class AgentSubmitDto {
  @ApiProperty({ description: 'The applicant accepts the agent agreement' }) @IsBoolean() agreementAccepted!: boolean;
}

export class FloatTopUpDto {
  @ApiProperty({ example: '100000.00', description: 'PKR, from your own wallet' }) @IsString() @MaxLength(20) amount!: string;
}

export class FloatTransferDto {
  @ApiProperty({ example: '20000.00', description: 'PKR' }) @IsString() @MaxLength(20) amount!: string;
  @ApiProperty({ enum: ['distribute', 'recall'], description: 'distribute: to the sub-agent; recall: back from them' })
  @IsIn(['distribute', 'recall'])
  direction!: 'distribute' | 'recall';
}

export class InviteSubAgentDto {
  @ApiProperty({ example: '@usman', description: 'Their @tag, email or phone' }) @IsString() @MaxLength(120) handle!: string;
}

export class AgentDecisionDto {
  @ApiProperty({ enum: ['approve', 'reject'] }) @IsIn(['approve', 'reject']) decision!: 'approve' | 'reject';
  @ApiPropertyOptional({ enum: ['agent', 'super_agent'], description: 'What to approve them as; what they asked for by default' })
  @IsOptional()
  @IsIn(['agent', 'super_agent'])
  kind?: 'agent' | 'super_agent';
  @ApiPropertyOptional({ description: 'Required to reject: the applicant is told it' }) @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class AgentNoteDto {
  @ApiPropertyOptional({ description: 'Required to suspend: the agent is told it' }) @IsOptional() @IsString() @MaxLength(500) note?: string;
}

// --- P7.2: cash at an agent, and settlement --------------------------------------

export class CashOpDto {
  @ApiProperty({ example: '03001234567', description: "The customer's phone, @tag or email" }) @IsString() @MaxLength(120) customer!: string;
  @ApiProperty({ example: '5000.00', description: 'PKR, at most Rs 50,000' }) @IsString() @MaxLength(20) amount!: string;
}

export class CashConfirmDto {
  @ApiProperty({ example: '123456', description: 'The six-digit code the customer reads out' }) @IsString() @MaxLength(12) code!: string;
}

export class SettlementDto {
  @ApiPropertyOptional({ example: '10000.00', description: 'Float to return to your wallet as well (PKR). Commission is always settled in full.' })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  float?: string;
}
