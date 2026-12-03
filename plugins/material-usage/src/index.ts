// Material usage (analyzer): registers the calculation in usage.ts. Reads no context.
import { defineAnalyzer } from './analyzer';
import { analyze, type P } from './usage';

defineAnalyzer<P>({ apply: analyze });
