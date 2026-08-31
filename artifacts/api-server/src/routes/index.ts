import { Router, type IRouter } from "express";
import healthRouter from "./health";
import { resolveRouter } from "./resolve";

const router: IRouter = Router();

router.use(healthRouter);
router.use(resolveRouter);

export default router;
