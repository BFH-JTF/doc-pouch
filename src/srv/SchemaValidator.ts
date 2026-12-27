import {boolean, number, object, ObjectSchema, string, array, mixed} from 'yup';
import winston from 'winston';

export default class SchemaValidator {
    userCreationSchema: ObjectSchema<object>;
    userLoginSchema: ObjectSchema<object>;
    userUpdateSchema: ObjectSchema<object>;
    forgotPasswordSchema: ObjectSchema<object>;
    resetPasswordSchema: ObjectSchema<object>;
    documentCreationSchema: ObjectSchema<object>;
    documentUpdateSchema: ObjectSchema<object>;
    structureCreationSchema: ObjectSchema<object>;
    structureUpdateSchema: ObjectSchema<object>;
    documentFetchSchema: ObjectSchema<object>;
    anonymousStructureSetSchema: ObjectSchema<object>;
    protectedStructureSetSchema: ObjectSchema<object>;
    anonymousStructureRemoveSchema: ObjectSchema<object>;
    oidcClientCreationSchema: ObjectSchema<object>;
    oidcClientUpdateSchema: ObjectSchema<object>;
    oidcRegistrationTokenCreationSchema: ObjectSchema<object>;
    private logger: winston.Logger;

    constructor(logger: winston.Logger) {
        this.logger = logger;

        this.userCreationSchema = object({
            name: string().required(),
            password: string().optional().min(8),
            email: string().required().email(),
            department: string().required(),
            group: string().required(),
            isAdmin: boolean().required(),
            role: string().optional().oneOf(["member", "manager", "admin"]),
            // RP-facing group memberships published via the OIDC `groups`
            // scope. Deliberately separate from the document-sharing
            // `group`/`department` pair.
            oidcGroups: array().of(string().max(255)).optional(),
        });

        this.userLoginSchema = object({
            name: string().required(),
            password: string().required(),
        });

        this.userUpdateSchema = object({
            name: string().optional(),
            email: string().optional().email(),
            department: string().optional(),
            group: string().optional(),
            isAdmin: boolean().optional(),
            role: string().optional().oneOf(["member", "manager", "admin"]),
            oidcGroups: array().of(string().max(255)).optional(),
        });

        this.forgotPasswordSchema = object({
            email: string().required().email(),
        });

        this.resetPasswordSchema = object({
            token: string().required(),
            password: string().required().min(8),
        });

        this.documentCreationSchema = object({
            type: number().required(),
            subType: number().required(),
            title: string().required(),
            description: string().optional(),
            shareWithGroup: boolean().required(),
            shareWithDepartment: boolean().required(),
            public: boolean().required(),
            anonymous: boolean().optional(),
            content: mixed()
                .test(
                    'is-array-or-object',
                    'Content must be either an array or an object',
                    (value) => {
                        return Array.isArray(value) || (typeof value === 'object' && value !== null);
                    }
                )
                .required()
        });

        this.documentUpdateSchema = object({
            owner: string().optional(),
            type: number().optional(),
            subType: number().optional(),
            title: string().optional(),
            description: string().optional(),
            shareWithGroup: boolean().optional(),
            shareWithDepartment: boolean().optional(),
            public: boolean().optional(),
            content: mixed()
                .test(
                    'is-array-or-object',
                    'Content must be either an array or an object',
                    (value) => {
                        // PATCH bodies may omit content entirely (e.g. an
                        // owner reassignment) so only validate the shape
                        // when the caller actually provided a value.
                        if (value === undefined) return true;
                        return Array.isArray(value) || (typeof value === 'object' && value !== null);
                    }
                )
                .optional()
        });

        this.structureCreationSchema = object({
            name: string().required(),
            description: string().optional(),
            type: number().required(),
            subType: number().required(),
            fields: array().of(
                object({
                    name: string().required(),
                    displayName: string().optional(),
                    type: string().required(),
                    items: string().optional(),
                })
            ).required(),
        });

        this.structureUpdateSchema = object({
            name: string().optional(),
            description: string().optional(),
            type: number().required(),
            subType: number().required(),
            fields: array().of(
                object({
                    name: string().required(),
                    displayName: string().optional(),
                    type: string().required(),
                    items: string().optional(),
                })
            ).optional(),
        });

        this.documentFetchSchema = object({
            _id: string().optional(),
            owner: string().optional(),
            description: string().optional(),
            title: string().optional(),
            type: number().optional(),
            subType: number().optional(),
            shareWithGroup: boolean().optional(),
            shareWithDepartment: boolean().optional(),
            public: boolean().optional(),
        })

        this.anonymousStructureSetSchema = object({
            type: number().required(),
            subType: number().required(),
        });

        this.protectedStructureSetSchema = object({
            type: number().required(),
            subType: number().required(),
            minRole: string().required().oneOf(["manager", "admin", "superadmin"]),
        });

        this.anonymousStructureRemoveSchema = object({
            type: number().required(),
            subType: number().required(),
        });

        // Admin-managed OIDC applications. Public clients (PKCE,
        // token_endpoint_auth_method: 'none') are the default; confidential
        // clients (client_secret_basic / client_secret_post) are opt-in —
        // the server generates the secret, it is never user-supplied. The
        // server decides grant types/response types, so they are not
        // user-supplied here. Redirect URI formats (https, or http on
        // loopback) are checked separately in NetworkManager so the error
        // message can name the offending URI.
        this.oidcClientCreationSchema = object({
            clientId: string().optional().matches(/^[a-zA-Z0-9._~-]{6,64}$/, 'clientId must be 6-64 characters and only contain letters, digits, ".", "_", "~" and "-"'),
            clientName: string().optional().max(200),
            redirectUris: array().of(string().required()).min(1).required(),
            postLogoutRedirectUris: array().of(string().required()).optional(),
            allowOfflineAccess: boolean().optional(),
            tokenEndpointAuthMethod: string().optional().oneOf(
                ['none', 'client_secret_basic', 'client_secret_post'],
                'tokenEndpointAuthMethod must be one of "none", "client_secret_basic" or "client_secret_post"',
            ),
        });

        this.oidcClientUpdateSchema = object({
            clientName: string().optional().max(200),
            redirectUris: array().of(string().required()).min(1).optional(),
            postLogoutRedirectUris: array().of(string().required()).optional(),
            tokenEndpointAuthMethod: string().optional().oneOf(
                ['none', 'client_secret_basic', 'client_secret_post'],
                'tokenEndpointAuthMethod must be one of "none", "client_secret_basic" or "client_secret_post"',
            ),
        });

        this.oidcRegistrationTokenCreationSchema = object({
            label: string().optional().max(100),
            expiresInDays: number().optional().integer().min(1).max(3650),
        });

        this.logger.debug('SchemaValidator initialized with schemas');
    }

    getValidatedObject(template: string, userInput: object): object | false {
    try {
        let res: object;
        switch (template) {
            case "userCreation":
                res = this.userCreationSchema.validateSync(userInput, { abortEarly: false, stripUnknown: true });
                break;
            case "userLogin":
                res = this.userLoginSchema.validateSync(userInput, { abortEarly: false, stripUnknown: true });
                break;
            case "userUpdate":
                res = this.userUpdateSchema.validateSync(userInput, { abortEarly: false, stripUnknown: true });
                break;
            case "forgotPassword":
                res = this.forgotPasswordSchema.validateSync(userInput, {abortEarly: false, stripUnknown: true});
                break;
            case "resetPassword":
                res = this.resetPasswordSchema.validateSync(userInput, {abortEarly: false, stripUnknown: true});
                break;
            case "documentCreation":
                res = this.documentCreationSchema.validateSync(userInput, { abortEarly: false, stripUnknown: false });
                break;
            case "documentUpdate":
                res = this.documentUpdateSchema.validateSync(userInput, { abortEarly: false, stripUnknown: true });
                break;
            case "documentFetch":
                res = this.documentFetchSchema.validateSync(userInput, { abortEarly: false, stripUnknown: true });
                break;
            case "structureCreation":
                res = this.structureCreationSchema.validateSync(userInput, { abortEarly: false, stripUnknown: true });
                break;
            case "structureUpdate":
                res = this.structureUpdateSchema.validateSync(userInput, { abortEarly: false, stripUnknown: true });
                break;
            case "protectedStructureSet":
                res = this.protectedStructureSetSchema.validateSync(userInput, {abortEarly: false, stripUnknown: true});
                break;
            case "anonymousStructureSet":
                res = this.anonymousStructureSetSchema.validateSync(userInput, {abortEarly: false, stripUnknown: true});
                break;
            case "anonymousStructureRemove":
                res = this.anonymousStructureRemoveSchema.validateSync(userInput, {
                    abortEarly: false,
                    stripUnknown: true
                });
                break;
            case "oidcClientCreation":
                res = this.oidcClientCreationSchema.validateSync(userInput, {abortEarly: false, stripUnknown: true});
                break;
            case "oidcClientUpdate":
                res = this.oidcClientUpdateSchema.validateSync(userInput, {abortEarly: false, stripUnknown: true});
                break;
            case "oidcRegistrationTokenCreation":
                res = this.oidcRegistrationTokenCreationSchema.validateSync(userInput, {abortEarly: false, stripUnknown: true});
                break;
            default:
                const errorMsg = `Unknown schema template: ${template}`;
                this.logger.error(errorMsg);
                return false;
        }

        this.logger.debug(`Validation successful for schema: ${template}`);

        return res;
    }
    catch (error: any) {
        this.logger.error(`Validation error for schema: ${template}`, { 
            error: error.message,
            errors: error.errors,
            inputFields: Object.keys(userInput)
        });

        return false;
    }
}
}
