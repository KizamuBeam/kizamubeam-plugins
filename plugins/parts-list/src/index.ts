// Parts list (analyzer): registers the table in list.ts. Reads no context.
import { defineAnalyzer } from './analyzer';
import { analyze, type P } from './list';

defineAnalyzer<P>({ apply: analyze });
