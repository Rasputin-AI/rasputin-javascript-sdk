import type ts from 'typescript';

export type CaptureClass = 'full' | 'structure' | 'skip' | 'reactive-sparse';

export type CompilerFunctionRole =
	| 'component-wrapper'
	| 'presentational-wrapper'
	| 'generated-block'
	| 'generated-accessor'
	| 'generated-callback'
	| 'generated-prop-thunk'
	| 'user-callback'
	| 'reactive'
	| 'store-subscription';

export type CompilerFunctionDecision = {
	captureClass: CaptureClass;
	captureReason: string;
	role: CompilerFunctionRole;
	inferredName?: string;
	reactiveKind?: 'derived' | 'effect' | 'effect.pre';
	useSyntheticLocation?: boolean;
};

export type CompilerBodyFacts = {
	isLiteralOnly: boolean;
	isIdentity: boolean;
	isSimpleRead: boolean;
	isPredicate: boolean;
};

export type CompilerPolicy = {
	isCompiledModulePath(path: string): boolean;
	classifyFunction(input: {
		node: ts.FunctionLikeDeclaration & { body: ts.ConciseBody };
		sourceFile: ts.SourceFile;
		filePath: string;
		name: string;
		body: CompilerBodyFacts;
	}): CompilerFunctionDecision | undefined;
	finalizeClassifications?(
		items: Array<{
			captureClass: CaptureClass;
			captureReason: string;
			compilerRole?: CompilerFunctionRole;
		}>,
	): void;
	isCompilerCall(input: {
		node: ts.CallExpression | ts.NewExpression;
		sourceFile: ts.SourceFile;
		filePath: string;
	}): boolean;
};
